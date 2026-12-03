import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CloudinaryService } from 'src/cloudinary/cloudinary.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { RefundsService } from '../refunds/refunds.service';
import { CreateEventDto } from './dto/create-event.dto';
import { UpdateEventDto } from './dto/update-event.dto';
import { QueryAdminEventsDto } from './dto/query-admin-events.dto';
import { QueryOrganizerEventsDto } from './dto/query-organizer-events.dto';
import { SearchInvitableUsersDto } from './dto/search-invitable-users.dto';
import { AddEventStaffDto } from './dto/add-event-staff.dto';
import { buildPaginatedResponse } from '../shared/helpers/paginate';
import { Prisma, Role } from '../../generated/prisma/client';

type UploadedFile = {
  buffer: Buffer;
  originalname: string;
  mimetype: string;
  size: number;
};

@Injectable()
export class EventsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cloudinary: CloudinaryService,
    private readonly auditLogs: AuditLogsService,
    private readonly refundsService: RefundsService,
  ) {}

  async getEvents() {
    return await this.prisma.event.findMany({
      where: {
        status: 'PUBLISHED',
        endDatetime: { gt: new Date() },
      },
      include: {
        category: true,
        ticketTypes: true,
      },
      orderBy: {
        startDatetime: 'asc',
      },
    });
  }

  async getMostPopularEvents() {
    return await this.prisma.event.findMany({
      where: {
        status: 'PUBLISHED',
        endDatetime: { gt: new Date() },
      },
      include: {
        category: true,
        ticketTypes: true,
      },
      orderBy: {
        ticketTypes: {
          _count: 'desc',
        },
      },
    });
  }

  async getAdminEvents(query?: QueryAdminEventsDto) {
    const page = query?.page || 1;
    const limit = query?.limit || 10;
    const skip = (page - 1) * limit;

    const where: Prisma.EventWhereInput = {};

    if (query?.status) {
      where.status = query.status;
    }

    if (query?.categoryId) {
      where.categoryId = query.categoryId;
    }

    if (query?.search) {
      where.OR = [
        { title: { contains: query.search, mode: 'insensitive' } },
        { location: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const [events, total] = await Promise.all([
      this.prisma.event.findMany({
        where,
        include: {
          category: true,
          organizer: {
            select: {
              id: true,
              email: true,
              fullName: true,
              organizerProfile: {
                select: {
                  id: true,
                  organizationName: true,
                  status: true,
                },
              },
            },
          },
          ticketTypes: true,
        },
        orderBy: {
          createdAt: 'desc',
        },
        skip,
        take: limit,
      }),
      this.prisma.event.count({ where }),
    ]);

    return buildPaginatedResponse(events, total, page, limit);
  }

  async eventDetail(id: string, includeNonPublished = false) {
    const event = await this.prisma.event.findFirst({
      where: {
        id,
        ...(includeNonPublished
          ? {}
          : { status: 'PUBLISHED', endDatetime: { gt: new Date() } }),
      },
      include: {
        category: true,
        organizer: {
          select: {
            id: true,
            fullName: true,
            organizerProfile: {
              select: {
                organizationName: true,
              },
            },
          },
        },
        ticketTypes: true,
      },
    });

    if (!event) {
      throw new NotFoundException('Event not found');
    }

    return event;
  }

  async createEvent(
    userId: string,
    dto: CreateEventDto,
    files: {
      coverImage?: UploadedFile[];
      venueImage?: UploadedFile[];
    },
  ) {
    const user = await this.prisma.user.findUnique({
      where: {
        id: userId,
      },
      include: {
        organizerProfile: true,
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (!user.organizerProfile) {
      throw new ForbiddenException('You do not have an organizer profile');
    }

    if (user.organizerProfile.status !== 'APPROVED') {
      throw new ForbiddenException(
        'Your organizer account has not been approved',
      );
    }

    if (!files.coverImage?.length) {
      throw new BadRequestException('Cover image is required');
    }

    const coverImage = files.coverImage?.[0];
    const venueImage = files.venueImage?.[0];

    const images = [coverImage, venueImage].filter(
      (file): file is UploadedFile => !!file,
    );

    const allowedExtensions = ['.jpg', '.jpeg', '.png', '.webp'];

    for (const file of images) {
      const extension = file.originalname
        .substring(file.originalname.lastIndexOf('.'))
        .toLowerCase();

      if (!allowedExtensions.includes(extension)) {
        throw new BadRequestException(
          `Invalid image type: ${file.originalname}`,
        );
      }
    }

    const maxFileSize = 5 * 1024 * 1024;

    for (const file of images) {
      if (file.size > maxFileSize) {
        throw new BadRequestException(`File ${file.originalname} exceeds 5 MB`);
      }
    }

    const startDatetime = new Date(dto.startDatetime);
    const endDatetime = new Date(dto.endDatetime);

    if (isNaN(startDatetime.getTime())) {
      throw new BadRequestException('Invalid start datetime');
    }

    if (isNaN(endDatetime.getTime())) {
      throw new BadRequestException('Invalid end datetime');
    }

    if (startDatetime >= endDatetime) {
      throw new BadRequestException(
        'End datetime must be after start datetime',
      );
    }

    const category = await this.prisma.category.findUnique({
      where: {
        id: dto.categoryId,
      },
    });

    if (!category) {
      throw new NotFoundException('Category not found');
    }

    const coverUpload = await this.cloudinary.uploadImage(coverImage);

    const venueUpload = venueImage
      ? await this.cloudinary.uploadImage(venueImage)
      : null;

    const uniqueInvitedIds = dto.invitedUserIds
      ? [...new Set(dto.invitedUserIds)]
      : [];

    if (uniqueInvitedIds.length > 0) {
      await this.validateStaffInvitees(userId, uniqueInvitedIds);
    }

    const event = await this.prisma.$transaction(async (tx) => {
      const created = await tx.event.create({
        data: {
          organizerId: userId,
          categoryId: dto.categoryId,
          title: dto.title,
          description: dto.description,
          location: dto.location,
          coverImageUrl: coverUpload.secure_url,
          coverImageId: coverUpload.public_id,
          venueImageUrl: venueUpload?.secure_url,
          venueImageId: venueUpload?.public_id,
          startDatetime,
          endDatetime,
          isRefundable: dto.isRefundable ?? true,
          status: 'DRAFT',
        },
      });

      if (uniqueInvitedIds.length > 0) {
        await tx.staffInvitation.createMany({
          data: uniqueInvitedIds.map((inviteeId) => ({
            eventId: created.id,
            userId: inviteeId,
          })),
        });
      }

      return created;
    });

    return {
      message: 'Event created successfully',
      event,
    };
  }

  async updateEvent(
    userId: string,
    eventId: string,
    dto: UpdateEventDto,
    files: {
      coverImage?: UploadedFile[];
      venueImage?: UploadedFile[];
    },
  ) {
    const event = await this.prisma.event.findUnique({
      where: {
        id: eventId,
      },
    });

    if (!event) {
      throw new NotFoundException('Event not found');
    }

    if (event.organizerId !== userId) {
      throw new ForbiddenException('You are not the owner of this event');
    }

    if (event.status !== 'DRAFT' && event.status !== 'REJECTED') {
      throw new ConflictException(
        'Only draft or rejected events can be updated',
      );
    }

    if (dto.categoryId) {
      const category = await this.prisma.category.findUnique({
        where: {
          id: dto.categoryId,
        },
      });

      if (!category) {
        throw new NotFoundException('Category not found');
      }
    }

    const startDatetime = dto.startDatetime
      ? new Date(dto.startDatetime)
      : event.startDatetime;

    const endDatetime = dto.endDatetime
      ? new Date(dto.endDatetime)
      : event.endDatetime;

    if (isNaN(startDatetime.getTime()) || isNaN(endDatetime.getTime())) {
      throw new BadRequestException('Invalid datetime');
    }

    if (startDatetime >= endDatetime) {
      throw new BadRequestException(
        'End datetime must be after start datetime',
      );
    }

    const coverImage = files.coverImage?.[0];
    const venueImage = files.venueImage?.[0];

    const images = [coverImage, venueImage].filter(
      (file): file is UploadedFile => !!file,
    );

    const allowedExtensions = ['.jpg', '.jpeg', '.png', '.webp'];

    for (const file of images) {
      const extension = file.originalname
        .substring(file.originalname.lastIndexOf('.'))
        .toLowerCase();

      if (!allowedExtensions.includes(extension)) {
        throw new BadRequestException(
          `Invalid image type: ${file.originalname}`,
        );
      }
    }

    const maxFileSize = 5 * 1024 * 1024;

    for (const file of images) {
      if (file.size > maxFileSize) {
        throw new BadRequestException(`File ${file.originalname} exceeds 5 MB`);
      }
    }

    let coverUpload;

    if (coverImage) {
      coverUpload = await this.cloudinary.uploadImage(coverImage);
    }

    let venueUpload;

    if (venueImage) {
      venueUpload = await this.cloudinary.uploadImage(venueImage);
    }

    const updatedEvent = await this.prisma.event.update({
      where: {
        id: eventId,
      },
      data: {
        ...(dto.title !== undefined && {
          title: dto.title,
        }),

        ...(dto.description !== undefined && {
          description: dto.description,
        }),

        ...(dto.location !== undefined && {
          location: dto.location,
        }),

        ...(dto.categoryId !== undefined && {
          categoryId: dto.categoryId,
        }),

        ...(dto.startDatetime !== undefined && {
          startDatetime,
        }),

        ...(dto.endDatetime !== undefined && {
          endDatetime,
        }),

        ...(dto.isRefundable !== undefined && {
          isRefundable: dto.isRefundable,
        }),

        ...(coverUpload && {
          coverImageUrl: coverUpload.secure_url,
          coverImageId: coverUpload.public_id,
        }),

        ...(venueUpload && {
          venueImageUrl: venueUpload.secure_url,
          venueImageId: venueUpload.public_id,
        }),

        ...(event.status === 'REJECTED' && {
          rejectionReason: null,
        }),
      },
    });

    return {
      message: 'Event updated successfully',
      event: updatedEvent,
    };
  }

  async submitEvent(userId: string, eventId: string) {
    const event = await this.prisma.event.findUnique({
      where: {
        id: eventId,
      },
    });

    if (!event) {
      throw new NotFoundException('Event not found');
    }

    if (event.organizerId !== userId) {
      throw new ForbiddenException('You are not the owner of this event');
    }

    if (event.status !== 'DRAFT' && event.status !== 'REJECTED') {
      throw new ConflictException(
        'Only draft or rejected events can be submitted',
      );
    }

    const updatedEvent = await this.prisma.event.update({
      where: {
        id: eventId,
      },
      data: {
        status: 'PENDING_REVIEW',
        rejectionReason: null,
      },
    });

    return {
      message: 'Event submitted for review',
      event: updatedEvent,
    };
  }

  async completeEvent(userId: string, eventId: string) {
    const event = await this.prisma.event.findUnique({
      where: {
        id: eventId,
      },
    });

    if (!event) {
      throw new NotFoundException('Event not found');
    }

    if (event.organizerId !== userId) {
      throw new ForbiddenException('You are not the owner of this event');
    }

    if (event.status === 'COMPLETED') {
      throw new ConflictException('Event is already marked as completed');
    }

    if (event.status !== 'PUBLISHED') {
      throw new ConflictException(
        'Only published events can be marked as completed',
      );
    }

    const now = new Date();
    if (new Date(event.endDatetime) > now) {
      throw new BadRequestException(
        'Event cannot be marked as completed until its scheduled end date and time have passed',
      );
    }

    const updatedEvent = await this.prisma.event.update({
      where: {
        id: eventId,
      },
      data: {
        status: 'COMPLETED',
      },
    });

    await this.auditLogs.log(userId, 'COMPLETE', 'Event', eventId, {
      title: event.title,
      previousStatus: event.status,
    });

    return {
      message: 'Event marked as completed successfully',
      event: updatedEvent,
    };
  }

  async approveEvent(eventId: string, actorId?: string) {
    const updatedEvent = await this.prisma.$transaction(
      async (tx) => {
        const event = await tx.event.findUnique({
          where: { id: eventId },
          include: {
            organizer: {
              include: {
                organizerProfile: true,
              },
            },
            ticketTypes: true,
            staffInvitations: {
              where: { activated: false },
              include: {
                user: {
                  select: {
                    id: true,
                    role: true,
                    emailVerified: true,
                    isSuspended: true,
                    organizerProfile: {
                      select: {
                        status: true,
                      },
                    },
                  },
                },
              },
            },
          },
        });

        if (!event) {
          throw new NotFoundException('Event not found');
        }

        if (
          !event.organizer.organizerProfile ||
          event.organizer.organizerProfile.status !== 'APPROVED'
        ) {
          throw new ConflictException('Organizer is not approved');
        }

        if (event.ticketTypes.length === 0) {
          throw new ConflictException(
            'EVent Must atleast have one ticket type before approval',
          );
        }

        const published = await tx.event.updateMany({
          where: {
            id: eventId,
            status: 'PENDING_REVIEW',
          },
          data: {
            status: 'PUBLISHED',
            rejectionReason: null,
          },
        });

        if (published.count === 0) {
          throw new ConflictException(
            'Only events pending review can be approved',
          );
        }

        for (const invitation of event.staffInvitations) {
          const user = invitation.user;

          if (
            !user.emailVerified ||
            user.isSuspended ||
            user.role === Role.ADMIN ||
            user.id === event.organizerId ||
            user.organizerProfile?.status === 'APPROVED'
          ) {
            continue;
          }

          if (user.role === Role.USER) {
            const promoted = await tx.user.updateMany({
              where: {
                id: user.id,
                role: Role.USER,
                emailVerified: true,
                isSuspended: false,
                OR: [
                  { organizerProfile: null },
                  { organizerProfile: { status: { not: 'APPROVED' } } },
                ],
              },
              data: { role: Role.STAFF },
            });

            if (promoted.count === 0) {
              continue;
            }
          }

          await tx.eventStaff.upsert({
            where: {
              eventId_userId: {
                eventId,
                userId: user.id,
              },
            },
            create: {
              eventId,
              userId: user.id,
            },
            update: {},
          });

          await tx.staffInvitation.updateMany({
            where: {
              id: invitation.id,
              activated: false,
            },
            data: { activated: true },
          });
        }

        await this.auditLogs.log(
          actorId ?? null,
          'APPROVE',
          'Event',
          eventId,
          {
            title: event.title,
            previousStatus: event.status,
            staffInvitationsProcessed: event.staffInvitations.length,
          },
          tx,
        );

        return tx.event.findUniqueOrThrow({
          where: { id: eventId },
          include: {
            category: true,
            organizer: {
              select: {
                id: true,
                fullName: true,
                organizerProfile: {
                  select: {
                    organizationName: true,
                  },
                },
              },
            },
            ticketTypes: true,
            staffs: {
              include: {
                user: {
                  select: {
                    id: true,
                    fullName: true,
                    email: true,
                  },
                },
              },
            },
          },
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    return {
      message: 'Event approved successfully',
      event: updatedEvent,
    };
  }

  async rejectEvent(eventId: string, reason: string, actorId?: string) {
    if (!reason || !reason.trim()) {
      throw new BadRequestException('Rejection reason is required');
    }

    const event = await this.prisma.event.findUnique({
      where: {
        id: eventId,
      },
    });

    if (!event) {
      throw new NotFoundException('Event not found');
    }

    if (event.status !== 'PENDING_REVIEW') {
      throw new ConflictException('Only events pending review can be rejected');
    }

    const updatedEvent = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.event.update({
        where: {
          id: eventId,
        },
        data: {
          status: 'REJECTED',
          rejectionReason: reason.trim(),
        },
        include: {
          category: true,
          organizer: {
            select: {
              id: true,
              fullName: true,
              organizerProfile: {
                select: {
                  organizationName: true,
                },
              },
            },
          },
          ticketTypes: true,
          staffs: {
            include: {
              user: {
                select: {
                  id: true,
                  fullName: true,
                  email: true,
                },
              },
            },
          },
        },
      });

      await this.auditLogs.log(
        actorId ?? null,
        'REJECT',
        'Event',
        eventId,
        { title: event.title, reason: reason.trim() },
        tx,
      );

      return updated;
    });

    return {
      message: 'Event rejected successfully',
      event: updatedEvent,
    };
  }

  async cancelEvent(eventId: string, reason: string, actorId?: string) {
    if (!reason || !reason.trim()) {
      throw new BadRequestException('Cancellation reason is required');
    }

    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      include: {
        ticketTypes: {
          include: {
            orderItems: {
              include: {
                order: true,
              },
            },
          },
        },
      },
    });

    if (!event) {
      throw new NotFoundException('Event not found');
    }

    if (event.status !== 'PUBLISHED' && event.status !== 'PENDING_REVIEW') {
      throw new ConflictException(
        'Only published or pending review events can be cancelled',
      );
    }

    const updatedEvent = await this.prisma.$transaction(async (tx) => {
      // If event is refundable, trigger automatic 100% cancellation refunds
      if (event.isRefundable) {
        await this.refundsService.triggerAutomaticEventCancellationRefunds(
          eventId,
          reason.trim(),
          actorId,
          tx,
        );
      }

      const updated = await tx.event.update({
        where: { id: eventId },
        data: {
          status: 'CANCELLED',
          rejectionReason: reason.trim(),
        },
        include: {
          category: true,
          organizer: {
            select: {
              id: true,
              fullName: true,
              organizerProfile: {
                select: {
                  organizationName: true,
                },
              },
            },
          },
          ticketTypes: true,
          staffs: {
            include: {
              user: {
                select: {
                  id: true,
                  fullName: true,
                  email: true,
                },
              },
            },
          },
        },
      });

      await this.auditLogs.log(
        actorId ?? null,
        'CANCEL',
        'Event',
        eventId,
        {
          title: event.title,
          reason: reason.trim(),
          previousStatus: event.status,
        },
        tx,
      );

      return updated;
    });

    return {
      message: 'Event cancelled successfully',
      event: updatedEvent,
    };
  }

  private async assertApprovedOrganizer(organizerId: string) {
    const organizer = await this.prisma.user.findUnique({
      where: { id: organizerId },
      include: { organizerProfile: true },
    });

    if (!organizer?.organizerProfile) {
      throw new ForbiddenException('You do not have an organizer profile');
    }

    if (
      organizer.isSuspended ||
      organizer.organizerProfile.status !== 'APPROVED'
    ) {
      throw new ForbiddenException(
        'Your organizer account has not been approved',
      );
    }

    return organizer;
  }

  private async validateStaffInvitees(
    organizerId: string,
    rawUserIds: string[],
  ) {
    const uniqueInvitedIds = [...new Set(rawUserIds)];

    if (uniqueInvitedIds.includes(organizerId)) {
      throw new BadRequestException('You cannot invite yourself as staff');
    }

    const invitedUsers = await this.prisma.user.findMany({
      where: { id: { in: uniqueInvitedIds } },
      select: {
        id: true,
        fullName: true,
        emailVerified: true,
        isSuspended: true,
        role: true,
        organizerProfile: {
          select: {
            status: true,
          },
        },
      },
    });

    const foundIds = new Set(invitedUsers.map((u) => u.id));
    const missingIds = uniqueInvitedIds.filter((id) => !foundIds.has(id));

    if (missingIds.length > 0) {
      throw new BadRequestException(
        `Users not found: ${missingIds.join(', ')}`,
      );
    }

    const errors: string[] = [];

    for (const u of invitedUsers) {
      if (!u.emailVerified) {
        errors.push(`User ${u.id} has not verified their email`);
      }
      if (u.isSuspended) {
        errors.push(`User ${u.id} is suspended`);
      }
      if (u.role === Role.ADMIN) {
        errors.push('Admin accounts cannot be invited as staff.');
      }
      if (u.organizerProfile?.status === 'APPROVED') {
        errors.push('Organizer accounts cannot be invited as staff.');
      }
    }

    if (errors.length > 0) {
      throw new BadRequestException(errors.length === 1 ? errors[0] : errors);
    }

    return { uniqueInvitedIds, invitedUsers };
  }

  async searchInvitableUsers(
    query: SearchInvitableUsersDto,
    organizerId: string,
  ) {
    await this.assertApprovedOrganizer(organizerId);

    const page = query.page || 1;
    const limit = Math.min(query.limit || 10, 20);
    const skip = (page - 1) * limit;

    let alreadyAddedIds = new Set<string>();
    if (query.eventId) {
      const event = await this.prisma.event.findUnique({
        where: { id: query.eventId },
        select: {
          id: true,
          organizerId: true,
          staffs: { select: { userId: true } },
          staffInvitations: { select: { userId: true } },
        },
      });
      if (!event) {
        throw new NotFoundException('Event not found');
      }
      if (event.organizerId !== organizerId) {
        throw new ForbiddenException('You are not the owner of this event');
      }
      alreadyAddedIds = new Set([
        ...event.staffs.map((s) => s.userId),
        ...event.staffInvitations.map((i) => i.userId),
      ]);
    }

    const where: Prisma.UserWhereInput = {
      emailVerified: true,
      isSuspended: false,
      id: { not: organizerId },
      OR: [
        { fullName: { contains: query.search, mode: 'insensitive' } },
        { email: { contains: query.search, mode: 'insensitive' } },
      ],
    };

    const [users, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        select: {
          id: true,
          email: true,
          fullName: true,
          avatar: true,
          role: true,
          organizerProfile: {
            select: {
              status: true,
            },
          },
        },
        orderBy: { fullName: 'asc' },
        skip,
        take: limit,
      }),
      this.prisma.user.count({ where }),
    ]);

    const mappedUsers = users.map((u) => {
      const isAdmin = u.role === Role.ADMIN;
      const isOrganizer = u.organizerProfile?.status === 'APPROVED';
      const alreadyAdded = alreadyAddedIds.has(u.id);
      const invitable = !isAdmin && !isOrganizer && !alreadyAdded;
      const ineligibleReason = isAdmin
        ? 'Admin accounts cannot be invited as staff.'
        : isOrganizer
          ? 'Organizer accounts cannot be invited as staff.'
          : alreadyAdded
            ? 'User is already assigned or invited to this event.'
            : null;

      return {
        id: u.id,
        email: u.email,
        fullName: u.fullName,
        avatar: u.avatar,
        role: u.role,
        isOrganizer,
        invitable,
        ineligibleReason,
      };
    });

    return buildPaginatedResponse(mappedUsers, total, page, limit);
  }

  async getMyEvents(userId: string, query?: QueryOrganizerEventsDto) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { organizerProfile: true },
    });

    if (
      !user?.organizerProfile ||
      user.organizerProfile.status !== 'APPROVED'
    ) {
      throw new ForbiddenException(
        'Your organizer account has not been approved',
      );
    }

    const page = query?.page || 1;
    const limit = query?.limit || 10;
    const skip = (page - 1) * limit;

    const where: Prisma.EventWhereInput = {
      organizerId: userId,
    };

    if (query?.status) {
      where.status = query.status;
    }

    if (query?.categoryId) {
      where.categoryId = query.categoryId;
    }

    if (query?.search) {
      where.OR = [
        { title: { contains: query.search, mode: 'insensitive' } },
        { location: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const [events, total] = await Promise.all([
      this.prisma.event.findMany({
        where,
        include: {
          category: true,
          ticketTypes: true,
          _count: {
            select: {
              staffs: true,
              staffInvitations: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.event.count({ where }),
    ]);

    return buildPaginatedResponse(events, total, page, limit);
  }

  async getOrganizerEventDetail(userId: string, eventId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      include: {
        category: true,
        ticketTypes: true,
        staffs: {
          include: {
            user: {
              select: {
                id: true,
                fullName: true,
                email: true,
                avatar: true,
              },
            },
          },
          orderBy: { createdAt: 'desc' },
        },
        staffInvitations: {
          where: { activated: false },
          include: {
            user: {
              select: {
                id: true,
                fullName: true,
                email: true,
                avatar: true,
              },
            },
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!event) {
      throw new NotFoundException('Event not found');
    }

    if (event.organizerId !== userId) {
      throw new ForbiddenException('You are not the owner of this event');
    }

    return event;
  }

  async getOrganizerEventCheckin(userId: string, eventId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: {
        id: true,
        title: true,
        status: true,
        startDatetime: true,
        endDatetime: true,
        organizerId: true,
      },
    });

    if (!event) {
      throw new NotFoundException('Event not found');
    }

    if (event.organizerId !== userId) {
      throw new ForbiddenException('You are not the owner of this event');
    }

    const [totalValid, totalRedeemed, recentRedemptions] = await Promise.all([
      this.prisma.issuedTicket.count({
        where: {
          isCancelled: false,
          orderItem: {
            ticketType: { eventId },
            order: { paymentStatus: 'PAID' },
          },
        },
      }),
      this.prisma.issuedTicket.count({
        where: {
          isCancelled: false,
          isRedeemed: true,
          orderItem: {
            ticketType: { eventId },
            order: { paymentStatus: 'PAID' },
          },
        },
      }),
      this.prisma.issuedTicket.findMany({
        where: {
          isCancelled: false,
          isRedeemed: true,
          orderItem: {
            ticketType: { eventId },
            order: { paymentStatus: 'PAID' },
          },
        },
        select: {
          id: true,
          ticketCode: true,
          redeemedAt: true,
          orderItem: {
            select: {
              ticketType: { select: { name: true } },
              order: { select: { user: { select: { fullName: true } } } },
            },
          },
        },
        orderBy: { redeemedAt: 'desc' },
        take: 20,
      }),
    ]);

    const remainingTickets = Math.max(0, totalValid - totalRedeemed);
    const redemptionRate =
      totalValid > 0
        ? Number(((totalRedeemed / totalValid) * 100).toFixed(2))
        : 0;

    return {
      eventId: event.id,
      eventTitle: event.title,
      eventStatus: event.status,
      startDatetime: event.startDatetime,
      endDatetime: event.endDatetime,
      statistics: {
        totalParticipants: totalValid,
        totalRedeemed,
        remainingTickets,
        redemptionRate,
      },
      recentRedemptions: recentRedemptions.map((t) => ({
        id: t.id,
        ticketCode: t.ticketCode,
        ticketType: t.orderItem.ticketType.name,
        buyerName: t.orderItem.order.user.fullName,
        redeemedAt: t.redeemedAt,
      })),
    };
  }

  async getOrganizerEventStaff(userId: string, eventId: string) {
    await this.assertApprovedOrganizer(userId);

    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: {
        id: true,
        title: true,
        status: true,
        organizerId: true,
        staffs: {
          include: {
            user: {
              select: {
                id: true,
                fullName: true,
                email: true,
                avatar: true,
                role: true,
              },
            },
          },
          orderBy: { createdAt: 'desc' },
        },
        staffInvitations: {
          where: { activated: false },
          include: {
            user: {
              select: {
                id: true,
                fullName: true,
                email: true,
                avatar: true,
                role: true,
              },
            },
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!event) {
      throw new NotFoundException('Event not found');
    }

    if (event.organizerId !== userId) {
      throw new ForbiddenException('You are not the owner of this event');
    }

    return {
      eventId: event.id,
      eventTitle: event.title,
      eventStatus: event.status,
      staffs: event.staffs,
      staffInvitations: event.staffInvitations,
    };
  }

  async addOrganizerEventStaff(
    userId: string,
    eventId: string,
    dto: AddEventStaffDto,
  ) {
    await this.assertApprovedOrganizer(userId);

    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: {
        id: true,
        title: true,
        status: true,
        organizerId: true,
      },
    });

    if (!event) {
      throw new NotFoundException('Event not found');
    }

    if (event.organizerId !== userId) {
      throw new ForbiddenException('You are not the owner of this event');
    }

    if (event.status === 'CANCELLED' || event.status === 'COMPLETED') {
      throw new ConflictException(
        'Cannot add staff to a cancelled or completed event',
      );
    }

    const { uniqueInvitedIds, invitedUsers } = await this.validateStaffInvitees(
      userId,
      dto.userIds,
    );

    const [existingStaff, existingInvitations] = await Promise.all([
      this.prisma.eventStaff.findMany({
        where: { eventId, userId: { in: uniqueInvitedIds } },
        select: { userId: true },
      }),
      this.prisma.staffInvitation.findMany({
        where: { eventId, userId: { in: uniqueInvitedIds } },
        select: { userId: true },
      }),
    ]);

    const duplicateIds = new Set([
      ...existingStaff.map((s) => s.userId),
      ...existingInvitations.map((i) => i.userId),
    ]);

    if (duplicateIds.size > 0) {
      throw new ConflictException(
        'One or more selected users are already assigned or invited to this event',
      );
    }

    const isPublished = event.status === 'PUBLISHED';

    await this.prisma.$transaction(
      async (tx) => {
        if (isPublished) {
          for (const invitee of invitedUsers) {
            if (invitee.role === Role.USER) {
              const promoted = await tx.user.updateMany({
                where: {
                  id: invitee.id,
                  role: Role.USER,
                  emailVerified: true,
                  isSuspended: false,
                  OR: [
                    { organizerProfile: null },
                    { organizerProfile: { status: { not: 'APPROVED' } } },
                  ],
                },
                data: { role: Role.STAFF },
              });

              if (promoted.count === 0) {
                throw new BadRequestException(
                  `User ${invitee.fullName} is no longer eligible for staff assignment`,
                );
              }
            }

            await tx.eventStaff.upsert({
              where: {
                eventId_userId: {
                  eventId,
                  userId: invitee.id,
                },
              },
              create: {
                eventId,
                userId: invitee.id,
              },
              update: {},
            });

            await tx.staffInvitation.upsert({
              where: {
                eventId_userId: {
                  eventId,
                  userId: invitee.id,
                },
              },
              create: {
                eventId,
                userId: invitee.id,
                activated: true,
              },
              update: {
                activated: true,
              },
            });
          }
        } else {
          await tx.staffInvitation.createMany({
            data: uniqueInvitedIds.map((inviteeId) => ({
              eventId,
              userId: inviteeId,
              activated: false,
            })),
          });
        }

        await this.auditLogs.log(
          userId,
          'ORGANIZER_ADD_STAFF',
          'Event',
          eventId,
          {
            eventId,
            eventTitle: event.title,
            eventStatus: event.status,
            addedUserIds: uniqueInvitedIds,
            activatedImmediately: isPublished,
          },
          tx,
        );
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    const updatedRoster = await this.getOrganizerEventStaff(userId, eventId);

    return {
      message: isPublished
        ? 'Staff members assigned to event successfully'
        : 'Staff invitations added to event successfully',
      ...updatedRoster,
    };
  }

  async removeOrganizerStaffInvitation(
    userId: string,
    eventId: string,
    invitationId: string,
  ) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, title: true, organizerId: true },
    });

    if (!event) {
      throw new NotFoundException('Event not found');
    }

    if (event.organizerId !== userId) {
      throw new ForbiddenException('You are not the owner of this event');
    }

    const invitation = await this.prisma.staffInvitation.findUnique({
      where: { id: invitationId },
      include: {
        user: { select: { fullName: true } },
      },
    });

    if (!invitation || invitation.eventId !== eventId) {
      throw new NotFoundException('Staff invitation not found for this event');
    }

    if (invitation.activated) {
      throw new ConflictException(
        'Activated invitation must be removed via staff assignment removal',
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.staffInvitation.delete({
        where: { id: invitationId },
      });

      await this.auditLogs.log(
        userId,
        'ORGANIZER_REMOVE_STAFF_INVITATION',
        'StaffInvitation',
        invitationId,
        {
          eventId,
          eventTitle: event.title,
          invitedUserId: invitation.userId,
          invitedUserName: invitation.user.fullName,
        },
        tx,
      );
    });

    return {
      message: 'Pending staff invitation removed successfully',
    };
  }

  async removeOrganizerStaff(
    userId: string,
    eventId: string,
    assignmentId: string,
  ) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, title: true, organizerId: true },
    });

    if (!event) {
      throw new NotFoundException('Event not found');
    }

    if (event.organizerId !== userId) {
      throw new ForbiddenException('You are not the owner of this event');
    }

    const assignment = await this.prisma.eventStaff.findUnique({
      where: { id: assignmentId },
      include: {
        user: {
          select: {
            id: true,
            fullName: true,
            role: true,
            organizerProfile: {
              select: {
                status: true,
              },
            },
          },
        },
      },
    });

    if (!assignment || assignment.eventId !== eventId) {
      throw new NotFoundException('Staff assignment not found for this event');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.eventStaff.delete({
        where: { id: assignmentId },
      });

      await tx.staffInvitation.deleteMany({
        where: {
          eventId,
          userId: assignment.userId,
        },
      });

      const remainingAssignments = await tx.eventStaff.count({
        where: { userId: assignment.userId },
      });

      let roleRestoredToUser = false;
      if (
        remainingAssignments === 0 &&
        assignment.user?.role === Role.STAFF &&
        assignment.user?.organizerProfile?.status !== 'APPROVED'
      ) {
        const restored = await tx.user.updateMany({
          where: {
            id: assignment.userId,
            role: Role.STAFF,
          },
          data: { role: Role.USER },
        });
        roleRestoredToUser = restored.count > 0;
      }

      await this.auditLogs.log(
        userId,
        'ORGANIZER_REMOVE_STAFF',
        'EventStaff',
        assignmentId,
        {
          eventId,
          eventTitle: event.title,
          staffUserId: assignment.userId,
          staffName: assignment.user.fullName,
          remainingAssignments,
          roleRestoredToUser,
        },
        tx,
      );
    });

    return {
      message: 'Staff assignment removed successfully',
    };
  }
}

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomBytes } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { buildPaginatedResponse } from '../shared/helpers/paginate';
import {
  Prisma,
  Role,
  SupportAbuseLabel,
  SupportTicketStatus,
} from '../../generated/prisma/client';
import { CreateSupportTicketDto } from './dto/create-support-ticket.dto';
import { SendSupportMessageDto } from './dto/send-support-message.dto';
import { QuerySupportTicketsDto } from './dto/query-support-tickets.dto';
import { FlagSupportUserDto } from './dto/flag-support-user.dto';

function sanitizeText(value: string): string {
  return Array.from(value)
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code === 9 || code === 10 || (code >= 32 && code !== 127);
    })
    .join('')
    .trim();
}

function generateTicketNumber(): string {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  const suffix = randomBytes(3).toString('hex').toUpperCase();
  return `SUP-${y}${m}${d}-${suffix}`;
}

@Injectable()
export class SupportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogs: AuditLogsService,
  ) {}

  private async verifyActiveUser(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        fullName: true,
        email: true,
        role: true,
        isSuspended: true,
        supportFlagLabel: true,
        supportFlaggedAt: true,
        organizerProfile: {
          select: {
            status: true,
            organizationName: true,
          },
        },
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (user.isSuspended) {
      throw new ForbiddenException('Suspended accounts cannot access support');
    }

    return user;
  }

  private async findOwnedTicketOrThrow(userId: string, ticketId: string) {
    const ticket = await this.prisma.supportTicket.findUnique({
      where: { id: ticketId },
      select: {
        id: true,
        ticketNumber: true,
        userId: true,
        title: true,
        status: true,
      },
    });

    if (!ticket) {
      throw new NotFoundException('Support ticket not found');
    }

    if (ticket.userId !== userId) {
      throw new ForbiddenException(
        'You do not have permission to access this support ticket',
      );
    }

    if (ticket.status === SupportTicketStatus.TRASHED) {
      throw new NotFoundException('Support ticket not found');
    }

    return ticket;
  }

  private async getUnreadMessageCountsByTicket(
    ticketIds: string[],
    incomingForRecipient: 'USER' | 'ADMIN',
  ): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (ticketIds.length === 0) {
      return counts;
    }

    const grouped = await this.prisma.supportMessage.groupBy({
      by: ['ticketId'],
      where: {
        ticketId: { in: ticketIds },
        readAt: null,
        senderRole:
          incomingForRecipient === 'USER' ? Role.ADMIN : { not: Role.ADMIN },
      },
      _count: { _all: true },
    });

    for (const row of grouped) {
      counts.set(row.ticketId, row._count._all);
    }

    return counts;
  }

  async createTicket(userId: string, dto: CreateSupportTicketDto) {
    const activeUser = await this.verifyActiveUser(userId);

    const title = sanitizeText(dto.title);
    const description = sanitizeText(dto.description);

    if (title.length < 3) {
      throw new BadRequestException(
        'Ticket title must be at least 3 characters',
      );
    }
    if (description.length < 10) {
      throw new BadRequestException(
        'Ticket description must be at least 10 characters',
      );
    }

    const isPotentialSpam = Boolean(activeUser.supportFlagLabel);
    const potentialSpamLabel = activeUser.supportFlagLabel ?? null;

    for (let attempt = 0; attempt < 3; attempt++) {
      const ticketNumber = generateTicketNumber();
      try {
        const ticket = await this.prisma.$transaction(async (tx) => {
          const created = await tx.supportTicket.create({
            data: {
              ticketNumber,
              userId,
              title,
              description,
              status: SupportTicketStatus.OPEN,
              isPotentialSpam,
              potentialSpamLabel,
              adminReadAt: null,
              lastMessageAt: new Date(),
            },
          });

          await this.auditLogs.log(
            userId,
            'CREATE_SUPPORT_TICKET',
            'SupportTicket',
            created.id,
            {
              ticketNumber: created.ticketNumber,
              title: created.title,
              isPotentialSpam,
              potentialSpamLabel,
            },
            tx,
          );

          return created;
        });

        const {
          isPotentialSpam: _hiddenFlag,
          potentialSpamLabel: _hiddenLabel,
          ...publicTicket
        } = ticket;
        void _hiddenFlag;
        void _hiddenLabel;

        return {
          message: 'Support ticket created successfully',
          ticket: publicTicket,
        };
      } catch (err: unknown) {
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002' &&
          attempt < 2
        ) {
          continue;
        }
        throw err;
      }
    }

    throw new ConflictException('Failed to generate unique ticket number');
  }

  async getMyTickets(userId: string, query: QuerySupportTicketsDto) {
    const page = query.page || 1;
    const limit = query.limit || 10;
    const skip = (page - 1) * limit;

    const where: Prisma.SupportTicketWhereInput = {
      userId,
    };

    if (query.status && query.status !== SupportTicketStatus.TRASHED) {
      where.status = query.status;
    } else {
      where.status = { not: SupportTicketStatus.TRASHED };
    }

    if (query.search?.trim()) {
      const q = query.search.trim();
      where.OR = [
        { ticketNumber: { contains: q, mode: 'insensitive' } },
        { title: { contains: q, mode: 'insensitive' } },
        { description: { contains: q, mode: 'insensitive' } },
      ];
    }

    const [tickets, total] = await Promise.all([
      this.prisma.supportTicket.findMany({
        where,
        include: {
          messages: {
            take: 1,
            orderBy: { createdAt: 'desc' },
            include: {
              sender: {
                select: {
                  id: true,
                  fullName: true,
                  role: true,
                },
              },
            },
          },
          _count: {
            select: { messages: true },
          },
        },
        orderBy: [{ lastMessageAt: 'desc' }, { createdAt: 'desc' }],
        skip,
        take: limit,
      }),
      this.prisma.supportTicket.count({ where }),
    ]);

    const unreadMap = await this.getUnreadMessageCountsByTicket(
      tickets.map((t) => t.id),
      'USER',
    );

    const data = tickets.map((ticket) => ({
      id: ticket.id,
      ticketNumber: ticket.ticketNumber,
      title: ticket.title,
      description: ticket.description,
      status: ticket.status,
      lastMessageAt: ticket.lastMessageAt,
      resolvedAt: ticket.resolvedAt,
      createdAt: ticket.createdAt,
      updatedAt: ticket.updatedAt,
      messageCount: ticket._count.messages,
      unreadCount: unreadMap.get(ticket.id) ?? 0,
      lastMessage: ticket.messages[0] ?? null,
    }));

    return buildPaginatedResponse(data, total, page, limit);
  }

  async getMyUnreadCount(userId: string) {
    const activeStatuses = {
      notIn: [SupportTicketStatus.SPAM, SupportTicketStatus.TRASHED],
    };

    const [unreadCount, unreadTicketsCount, user] = await Promise.all([
      this.prisma.supportMessage.count({
        where: {
          senderRole: Role.ADMIN,
          readAt: null,
          ticket: { userId, status: activeStatuses },
        },
      }),
      this.prisma.supportTicket.count({
        where: {
          userId,
          status: activeStatuses,
          messages: {
            some: {
              senderRole: Role.ADMIN,
              readAt: null,
            },
          },
        },
      }),
      this.prisma.user.findUnique({
        where: { id: userId },
        select: {
          supportFlagLabel: true,
          supportFlaggedAt: true,
          supportAlertDismissedAt: true,
        },
      }),
    ]);

    const dismissedAt = user?.supportAlertDismissedAt ?? null;
    const flaggedAt = user?.supportFlaggedAt ?? null;
    const showSupportWarning =
      !dismissedAt ||
      (flaggedAt !== null && flaggedAt.getTime() > dismissedAt.getTime());

    return {
      unreadCount,
      unreadTicketsCount,
      supportFlagLabel: user?.supportFlagLabel ?? null,
      supportFlaggedAt: flaggedAt,
      supportAlertDismissedAt: dismissedAt,
      showSupportWarning,
    };
  }

  async dismissMySupportAlert(userId: string) {
    await this.verifyActiveUser(userId);
    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: {
        supportAlertDismissedAt: new Date(),
      },
      select: {
        supportAlertDismissedAt: true,
      },
    });

    return {
      message: 'Support notice dismissed',
      supportAlertDismissedAt: updated.supportAlertDismissedAt,
    };
  }

  async getMyTicketDetail(userId: string, ticketId: string) {
    await this.findOwnedTicketOrThrow(userId, ticketId);

    const [ticket, unreadCount] = await Promise.all([
      this.prisma.supportTicket.findUniqueOrThrow({
        where: { id: ticketId },
        select: {
          id: true,
          ticketNumber: true,
          userId: true,
          title: true,
          description: true,
          status: true,
          adminReadAt: true,
          lastMessageAt: true,
          resolvedAt: true,
          resolvedById: true,
          createdAt: true,
          updatedAt: true,
          user: {
            select: {
              id: true,
              fullName: true,
              email: true,
              avatar: true,
              role: true,
              supportFlagLabel: true,
              supportFlaggedAt: true,
              organizerProfile: {
                select: {
                  status: true,
                  organizationName: true,
                },
              },
            },
          },
          messages: {
            orderBy: { createdAt: 'asc' },
            include: {
              sender: {
                select: {
                  id: true,
                  fullName: true,
                  avatar: true,
                  role: true,
                },
              },
            },
          },
        },
      }),
      this.prisma.supportMessage.count({
        where: {
          ticketId,
          senderRole: Role.ADMIN,
          readAt: null,
        },
      }),
    ]);

    return {
      ...ticket,
      unreadCount,
    };
  }

  async sendUserMessage(
    userId: string,
    ticketId: string,
    dto: SendSupportMessageDto,
  ) {
    await this.verifyActiveUser(userId);
    const ticket = await this.findOwnedTicketOrThrow(userId, ticketId);

    if (
      ticket.status === SupportTicketStatus.RESOLVED ||
      ticket.status === SupportTicketStatus.SPAM ||
      ticket.status === SupportTicketStatus.TRASHED
    ) {
      throw new ConflictException(
        'Cannot send messages to a closed or resolved support ticket',
      );
    }

    const sanitized = sanitizeText(dto.message);
    if (!sanitized) {
      throw new BadRequestException('Message cannot be empty');
    }

    const createdMessage = await this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const created = await tx.supportMessage.create({
        data: {
          ticketId,
          senderId: userId,
          senderRole: Role.USER,
          message: sanitized,
          readAt: null,
        },
        include: {
          sender: {
            select: {
              id: true,
              fullName: true,
              avatar: true,
              role: true,
            },
          },
        },
      });

      await tx.supportTicket.update({
        where: { id: ticketId },
        data: {
          lastMessageAt: now,
        },
      });

      return created;
    });

    return {
      message: 'Message sent successfully',
      data: createdMessage,
    };
  }

  async markUserMessagesRead(userId: string, ticketId: string) {
    await this.findOwnedTicketOrThrow(userId, ticketId);

    const result = await this.prisma.supportMessage.updateMany({
      where: {
        ticketId,
        senderRole: Role.ADMIN,
        readAt: null,
      },
      data: {
        readAt: new Date(),
      },
    });

    return {
      message: 'Messages marked as read',
      updatedCount: result.count,
    };
  }

  async getAdminStats() {
    const activeInboxFilter: Prisma.SupportTicketWhereInput = {
      status: {
        notIn: [SupportTicketStatus.SPAM, SupportTicketStatus.TRASHED],
      },
    };

    const [
      totalTickets,
      openTickets,
      inProgressTickets,
      resolvedTickets,
      spamTickets,
      trashedTickets,
      unreadTickets,
      unreadMessages,
    ] = await Promise.all([
      this.prisma.supportTicket.count({ where: activeInboxFilter }),
      this.prisma.supportTicket.count({
        where: { status: SupportTicketStatus.OPEN },
      }),
      this.prisma.supportTicket.count({
        where: { status: SupportTicketStatus.IN_PROGRESS },
      }),
      this.prisma.supportTicket.count({
        where: { status: SupportTicketStatus.RESOLVED },
      }),
      this.prisma.supportTicket.count({
        where: { status: SupportTicketStatus.SPAM },
      }),
      this.prisma.supportTicket.count({
        where: { status: SupportTicketStatus.TRASHED },
      }),
      this.prisma.supportTicket.count({
        where: {
          ...activeInboxFilter,
          OR: [
            { adminReadAt: null },
            {
              messages: {
                some: {
                  senderRole: { not: Role.ADMIN },
                  readAt: null,
                },
              },
            },
          ],
        },
      }),
      this.prisma.supportMessage.count({
        where: {
          senderRole: { not: Role.ADMIN },
          readAt: null,
          ticket: activeInboxFilter,
        },
      }),
    ]);

    return {
      totalTickets,
      openTickets,
      inProgressTickets,
      resolvedTickets,
      spamTickets,
      trashedTickets,
      unreadTickets,
      unreadMessages,
    };
  }

  async getAdminTickets(query: QuerySupportTicketsDto) {
    const page = query.page || 1;
    const limit = query.limit || 10;
    const skip = (page - 1) * limit;

    const where: Prisma.SupportTicketWhereInput = {};

    if (query.status) {
      where.status = query.status;
    } else {
      where.status = {
        notIn: [SupportTicketStatus.SPAM, SupportTicketStatus.TRASHED],
      };
    }

    if (query.search?.trim()) {
      const q = query.search.trim();
      where.OR = [
        { ticketNumber: { contains: q, mode: 'insensitive' } },
        { title: { contains: q, mode: 'insensitive' } },
        { user: { fullName: { contains: q, mode: 'insensitive' } } },
        { user: { email: { contains: q, mode: 'insensitive' } } },
        {
          user: {
            organizerProfile: {
              organizationName: { contains: q, mode: 'insensitive' },
            },
          },
        },
      ];
    }

    const [tickets, total] = await Promise.all([
      this.prisma.supportTicket.findMany({
        where,
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              email: true,
              avatar: true,
              role: true,
              supportFlagLabel: true,
              supportFlaggedAt: true,
              organizerProfile: {
                select: {
                  status: true,
                  organizationName: true,
                },
              },
            },
          },
          messages: {
            take: 1,
            orderBy: { createdAt: 'desc' },
            include: {
              sender: {
                select: {
                  id: true,
                  fullName: true,
                  role: true,
                },
              },
            },
          },
          _count: {
            select: { messages: true },
          },
        },
        orderBy: [{ status: 'asc' }, { lastMessageAt: 'desc' }],
        skip,
        take: limit,
      }),
      this.prisma.supportTicket.count({ where }),
    ]);

    const unreadMap = await this.getUnreadMessageCountsByTicket(
      tickets.map((t) => t.id),
      'ADMIN',
    );

    const data = tickets.map((ticket) => {
      const unreadMessagesCount = unreadMap.get(ticket.id) ?? 0;
      const hasUnread = unreadMessagesCount > 0 || ticket.adminReadAt === null;
      const unreadCount =
        unreadMessagesCount > 0
          ? unreadMessagesCount
          : ticket.adminReadAt === null
            ? 1
            : 0;

      return {
        id: ticket.id,
        ticketNumber: ticket.ticketNumber,
        title: ticket.title,
        description: ticket.description,
        status: ticket.status,
        isPotentialSpam: ticket.isPotentialSpam,
        potentialSpamLabel: ticket.potentialSpamLabel,
        adminReadAt: ticket.adminReadAt,
        lastMessageAt: ticket.lastMessageAt,
        resolvedAt: ticket.resolvedAt,
        createdAt: ticket.createdAt,
        updatedAt: ticket.updatedAt,
        user: {
          id: ticket.user.id,
          fullName: ticket.user.fullName,
          email: ticket.user.email,
          avatar: ticket.user.avatar,
          role: ticket.user.role,
          supportFlagLabel: ticket.user.supportFlagLabel ?? null,
          supportFlaggedAt: ticket.user.supportFlaggedAt ?? null,
          isOrganizer: ticket.user.organizerProfile?.status === 'APPROVED',
          organizationName:
            ticket.user.organizerProfile?.organizationName ?? null,
        },
        messageCount: ticket._count.messages,
        unreadCount,
        hasUnread,
        lastMessage: ticket.messages[0] ?? null,
      };
    });

    return buildPaginatedResponse(data, total, page, limit);
  }

  async getAdminTicketDetail(ticketId: string) {
    const ticket = await this.prisma.supportTicket.findUnique({
      where: { id: ticketId },
      include: {
        user: {
          select: {
            id: true,
            fullName: true,
            email: true,
            avatar: true,
            role: true,
            supportFlagLabel: true,
            supportFlaggedAt: true,
            organizerProfile: {
              select: {
                status: true,
                organizationName: true,
              },
            },
          },
        },
        messages: {
          orderBy: { createdAt: 'asc' },
          include: {
            sender: {
              select: {
                id: true,
                fullName: true,
                avatar: true,
                role: true,
              },
            },
          },
        },
      },
    });

    if (!ticket) {
      throw new NotFoundException('Support ticket not found');
    }

    const unreadMessagesCount = await this.prisma.supportMessage.count({
      where: {
        ticketId,
        senderRole: { not: Role.ADMIN },
        readAt: null,
      },
    });

    const unreadCount =
      unreadMessagesCount > 0
        ? unreadMessagesCount
        : ticket.adminReadAt === null
          ? 1
          : 0;

    return {
      ...ticket,
      user: {
        id: ticket.user.id,
        fullName: ticket.user.fullName,
        email: ticket.user.email,
        avatar: ticket.user.avatar,
        role: ticket.user.role,
        supportFlagLabel: ticket.user.supportFlagLabel ?? null,
        supportFlaggedAt: ticket.user.supportFlaggedAt ?? null,
        isOrganizer: ticket.user.organizerProfile?.status === 'APPROVED',
        organizationName:
          ticket.user.organizerProfile?.organizationName ?? null,
      },
      unreadCount,
    };
  }

  async replyAdminTicket(
    adminId: string,
    ticketId: string,
    dto: SendSupportMessageDto,
  ) {
    const ticket = await this.prisma.supportTicket.findUnique({
      where: { id: ticketId },
      select: {
        id: true,
        ticketNumber: true,
        status: true,
      },
    });

    if (!ticket) {
      throw new NotFoundException('Support ticket not found');
    }

    if (
      ticket.status === SupportTicketStatus.RESOLVED ||
      ticket.status === SupportTicketStatus.SPAM ||
      ticket.status === SupportTicketStatus.TRASHED
    ) {
      throw new ConflictException(
        'Cannot reply to a closed, spam, or trashed support ticket',
      );
    }

    const sanitized = sanitizeText(dto.message);
    if (!sanitized) {
      throw new BadRequestException('Reply message cannot be empty');
    }

    const nextStatus =
      ticket.status === SupportTicketStatus.OPEN
        ? SupportTicketStatus.IN_PROGRESS
        : ticket.status;

    const result = await this.prisma.$transaction(async (tx) => {
      const now = new Date();

      const created = await tx.supportMessage.create({
        data: {
          ticketId,
          senderId: adminId,
          senderRole: Role.ADMIN,
          message: sanitized,
          readAt: null,
        },
        include: {
          sender: {
            select: {
              id: true,
              fullName: true,
              avatar: true,
              role: true,
            },
          },
        },
      });

      await tx.supportMessage.updateMany({
        where: {
          ticketId,
          senderRole: { not: Role.ADMIN },
          readAt: null,
        },
        data: {
          readAt: now,
        },
      });

      const updatedTicket = await tx.supportTicket.update({
        where: { id: ticketId },
        data: {
          status: nextStatus,
          adminReadAt: now,
          lastMessageAt: now,
        },
      });

      await this.auditLogs.log(
        adminId,
        'ADMIN_REPLY_SUPPORT_TICKET',
        'SupportTicket',
        ticketId,
        {
          ticketNumber: ticket.ticketNumber,
          previousStatus: ticket.status,
          newStatus: updatedTicket.status,
          messageId: created.id,
        },
        tx,
      );

      return { created, ticketStatus: updatedTicket.status };
    });

    return {
      message: 'Reply sent successfully',
      data: result.created,
      ticketStatus: result.ticketStatus,
    };
  }

  async markAdminTicketRead(ticketId: string) {
    const ticket = await this.prisma.supportTicket.findUnique({
      where: { id: ticketId },
      select: { id: true, adminReadAt: true },
    });

    if (!ticket) {
      throw new NotFoundException('Support ticket not found');
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const now = new Date();

      if (ticket.adminReadAt === null) {
        await tx.supportTicket.update({
          where: { id: ticketId },
          data: { adminReadAt: now },
        });
      }

      const updatedMessages = await tx.supportMessage.updateMany({
        where: {
          ticketId,
          senderRole: { not: Role.ADMIN },
          readAt: null,
        },
        data: {
          readAt: now,
        },
      });

      return updatedMessages.count;
    });

    return {
      message: 'Ticket marked as read',
      updatedCount: result,
    };
  }

  private async transitionAdminTicketStatus(
    adminId: string,
    ticketId: string,
    targetStatus: SupportTicketStatus,
    auditAction: string,
    successMessage: string,
    alreadyInStatusMessage: string,
  ) {
    const ticket = await this.prisma.supportTicket.findUnique({
      where: { id: ticketId },
      select: {
        id: true,
        ticketNumber: true,
        status: true,
      },
    });

    if (!ticket) {
      throw new NotFoundException('Support ticket not found');
    }

    if (ticket.status === targetStatus) {
      throw new ConflictException(alreadyInStatusMessage);
    }

    const updatedTicket = await this.prisma.$transaction(async (tx) => {
      const now = new Date();

      const updateData: Prisma.SupportTicketUncheckedUpdateInput = {
        status: targetStatus,
        adminReadAt: now,
      };

      if (targetStatus === SupportTicketStatus.RESOLVED) {
        updateData.resolvedAt = now;
        updateData.resolvedById = adminId;
      } else if (targetStatus === SupportTicketStatus.OPEN) {
        updateData.resolvedAt = null;
        updateData.resolvedById = null;
      }

      const updated = await tx.supportTicket.update({
        where: { id: ticketId },
        data: updateData,
      });

      await tx.supportMessage.updateMany({
        where: {
          ticketId,
          senderRole: { not: Role.ADMIN },
          readAt: null,
        },
        data: {
          readAt: now,
        },
      });

      await this.auditLogs.log(
        adminId,
        auditAction,
        'SupportTicket',
        ticketId,
        {
          ticketNumber: ticket.ticketNumber,
          previousStatus: ticket.status,
          newStatus: targetStatus,
        },
        tx,
      );

      return updated;
    });

    return {
      message: successMessage,
      ticket: updatedTicket,
    };
  }

  async resolveTicket(adminId: string, ticketId: string) {
    return this.transitionAdminTicketStatus(
      adminId,
      ticketId,
      SupportTicketStatus.RESOLVED,
      'ADMIN_RESOLVE_SUPPORT_TICKET',
      'Support ticket resolved successfully',
      'Support ticket is already resolved',
    );
  }

  async moveTicketToSpam(adminId: string, ticketId: string) {
    return this.transitionAdminTicketStatus(
      adminId,
      ticketId,
      SupportTicketStatus.SPAM,
      'ADMIN_MARK_SUPPORT_TICKET_SPAM',
      'Support ticket moved to spam',
      'Support ticket is already in spam',
    );
  }

  async trashTicket(adminId: string, ticketId: string) {
    return this.transitionAdminTicketStatus(
      adminId,
      ticketId,
      SupportTicketStatus.TRASHED,
      'ADMIN_TRASH_SUPPORT_TICKET',
      'Support ticket moved to trash',
      'Support ticket is already trashed',
    );
  }

  async restoreTicket(adminId: string, ticketId: string) {
    const ticket = await this.prisma.supportTicket.findUnique({
      where: { id: ticketId },
      select: { id: true, status: true },
    });

    if (!ticket) {
      throw new NotFoundException('Support ticket not found');
    }

    if (
      ticket.status !== SupportTicketStatus.SPAM &&
      ticket.status !== SupportTicketStatus.TRASHED
    ) {
      throw new ConflictException(
        'Only spam or trashed tickets can be restored',
      );
    }

    return this.transitionAdminTicketStatus(
      adminId,
      ticketId,
      SupportTicketStatus.OPEN,
      'ADMIN_RESTORE_SUPPORT_TICKET',
      'Support ticket restored to open inbox',
      'Support ticket is already open',
    );
  }

  async dismissPotentialSpam(adminId: string, ticketId: string) {
    const ticket = await this.prisma.supportTicket.findUnique({
      where: { id: ticketId },
      select: {
        id: true,
        ticketNumber: true,
        isPotentialSpam: true,
        potentialSpamLabel: true,
      },
    });

    if (!ticket) {
      throw new NotFoundException('Support ticket not found');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const next = await tx.supportTicket.update({
        where: { id: ticketId },
        data: {
          isPotentialSpam: false,
          potentialSpamLabel: null,
        },
      });

      await this.auditLogs.log(
        adminId,
        'ADMIN_DISMISS_SUPPORT_SPAM_LABEL',
        'SupportTicket',
        ticketId,
        {
          ticketNumber: ticket.ticketNumber,
          previousLabel: ticket.potentialSpamLabel,
        },
        tx,
      );

      return next;
    });

    return {
      message: 'Potential spam label dismissed',
      ticket: updated,
    };
  }

  async setUserSupportFlag(
    adminId: string,
    targetUserId: string,
    dto: FlagSupportUserDto,
  ) {
    const targetUser = await this.prisma.user.findUnique({
      where: { id: targetUserId },
      select: {
        id: true,
        fullName: true,
        email: true,
        role: true,
        supportFlagLabel: true,
      },
    });

    if (!targetUser) {
      throw new NotFoundException('User not found');
    }

    if (targetUser.role === Role.ADMIN) {
      throw new BadRequestException('Administrator accounts cannot be flagged');
    }

    const nextLabel: SupportAbuseLabel | null = dto.label ?? null;
    const now = new Date();

    const updated = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.update({
        where: { id: targetUserId },
        data: {
          supportFlagLabel: nextLabel,
          supportFlaggedAt: nextLabel ? now : null,
          supportFlaggedById: nextLabel ? adminId : null,
        },
        select: {
          id: true,
          fullName: true,
          email: true,
          supportFlagLabel: true,
          supportFlaggedAt: true,
        },
      });

      await this.auditLogs.log(
        adminId,
        nextLabel ? 'ADMIN_FLAG_SUPPORT_USER' : 'ADMIN_UNFLAG_SUPPORT_USER',
        'User',
        targetUserId,
        {
          previousLabel: targetUser.supportFlagLabel,
          newLabel: nextLabel,
        },
        tx,
      );

      return user;
    });

    return {
      message: nextLabel
        ? `User flagged as ${nextLabel}`
        : 'User support flag cleared',
      user: updated,
    };
  }
}

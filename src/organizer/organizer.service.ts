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
import { ApplyOrganizerDto } from './dto/apply-org';
import { QueryOrganizersDto } from './dto/query-organizers.dto';
import { buildPaginatedResponse } from '../shared/helpers/paginate';
import { Prisma, RefundStatus } from '../../generated/prisma/client';

type UploadedFile = {
  buffer: Buffer;
  originalname: string;
  mimetype: string;
  size: number;
};

function toMoneyNumber(value: Prisma.Decimal): number {
  return Number(
    value.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toFixed(2),
  );
}

function getMonthKey(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(date);
  const year =
    parts.find((p) => p.type === 'year')?.value ??
    String(date.getUTCFullYear());
  const month =
    parts.find((p) => p.type === 'month')?.value ??
    String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

@Injectable()
export class OrganizerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cloudinary: CloudinaryService,
    private readonly auditLogs: AuditLogsService,
  ) {}

  async applyOrgs(
    userId: string,
    dto: ApplyOrganizerDto,
    files: {
      businessLicense?: UploadedFile[];
      guaranteeLetter?: UploadedFile[];
      organizationRegistration?: UploadedFile[];
      identityCard?: UploadedFile[];
    },
  ) {
    // Cek user
    const user = await this.prisma.user.findUnique({
      where: {
        id: userId,
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    // Cek apakah user sudah pernah apply
    const existingOrganizer = await this.prisma.organizerProfile.findUnique({
      where: {
        userId: user.id,
      },
    });

    if (existingOrganizer) {
      if (existingOrganizer.status === 'PENDING') {
        throw new ConflictException(
          'Your organizer application is still being reviewed',
        );
      }

      if (existingOrganizer.status === 'APPROVED') {
        throw new ConflictException('You are already an approved organizer');
      }
    }

    // Validasi file
    if (!files.businessLicense?.length) {
      throw new BadRequestException('Business license is required');
    }

    if (!files.guaranteeLetter?.length) {
      throw new BadRequestException('Guarantee letter is required');
    }

    if (!files.organizationRegistration?.length) {
      throw new BadRequestException('Organization registration is required');
    }

    if (!files.identityCard?.length) {
      throw new BadRequestException('Identity card is required');
    }

    // Ambil file
    const businessLicense = files.businessLicense[0];
    const guaranteeLetter = files.guaranteeLetter[0];
    const organizationRegistration = files.organizationRegistration[0];
    const identityCard = files.identityCard[0];

    // Validasi format file
    const allowedMimeTypes = ['image/jpeg', 'image/png', 'image/webp'];

    const documents = [
      businessLicense,
      guaranteeLetter,
      organizationRegistration,
      identityCard,
    ];

    for (const file of documents) {
      if (!allowedMimeTypes.includes(file.mimetype)) {
        throw new BadRequestException(
          `Invalid image type: ${file.originalname}`,
        );
      }
    }

    // Validasi ukuran file
    const maxFileSize = 5 * 1024 * 1024;

    for (const file of documents) {
      if (file.size > maxFileSize) {
        throw new BadRequestException(`File ${file.originalname} exceeds 5 MB`);
      }
    }

    // Upload gambar ke Cloudinary
    const businessLicenseUpload =
      await this.cloudinary.uploadImage(businessLicense);

    const guaranteeLetterUpload =
      await this.cloudinary.uploadImage(guaranteeLetter);

    const organizationRegistrationUpload = await this.cloudinary.uploadImage(
      organizationRegistration,
    );

    const identityCardUpload = await this.cloudinary.uploadImage(identityCard);

    // Kalau sebelumnya REJECTED, hapus dokumen lama
    if (existingOrganizer) {
      await this.prisma.organizerDocument.deleteMany({
        where: {
          organizerId: existingOrganizer.id,
        },
      });
    }

    // Buat atau update Organizer Profile
    let organizer;

    if (existingOrganizer) {
      organizer = await this.prisma.organizerProfile.update({
        where: {
          id: existingOrganizer.id,
        },
        data: {
          ...dto,
          status: 'PENDING',
          rejectionReason: null,
        },
      });
    } else {
      organizer = await this.prisma.organizerProfile.create({
        data: {
          userId: user.id,
          ...dto,
          status: 'PENDING',
        },
      });
    }

    // Simpan dokumen
    await this.prisma.organizerDocument.createMany({
      data: [
        {
          organizerId: organizer.id,
          type: 'BUSINESS_LICENSE',
          fileUrl: businessLicenseUpload.secure_url,
          publicId: businessLicenseUpload.public_id,
        },
        {
          organizerId: organizer.id,
          type: 'GUARANTEE_LETTER',
          fileUrl: guaranteeLetterUpload.secure_url,
          publicId: guaranteeLetterUpload.public_id,
        },
        {
          organizerId: organizer.id,
          type: 'ORGANIZATION_REGISTRATION',
          fileUrl: organizationRegistrationUpload.secure_url,
          publicId: organizationRegistrationUpload.public_id,
        },
        {
          organizerId: organizer.id,
          type: 'IDENTITY_CARD',
          fileUrl: identityCardUpload.secure_url,
          publicId: identityCardUpload.public_id,
        },
      ],
    });

    return {
      message: 'Organizer application submitted successfully',
      status: organizer.status,
      organizerId: organizer.id,
    };
  }

  async getMyOrganizerProfile(userId: string) {
    const organizer = await this.prisma.organizerProfile.findUnique({
      where: {
        userId,
      },
      include: {
        documents: true,
      },
    });

    if (!organizer) {
      throw new NotFoundException(
        'Organizer profile not found. Please apply first',
      );
    }

    return organizer;
  }

  async getAllOrganizerApplications(query?: QueryOrganizersDto) {
    const page = query?.page || 1;
    const limit = query?.limit || 10;
    const skip = (page - 1) * limit;

    const where: Prisma.OrganizerProfileWhereInput = {};

    if (query?.status) {
      where.status = query.status;
    }

    if (query?.search) {
      where.OR = [
        { organizationName: { contains: query.search, mode: 'insensitive' } },
        { user: { fullName: { contains: query.search, mode: 'insensitive' } } },
        { user: { email: { contains: query.search, mode: 'insensitive' } } },
      ];
    }

    const [organizers, total] = await Promise.all([
      this.prisma.organizerProfile.findMany({
        where,
        include: {
          user: {
            select: {
              id: true,
              email: true,
              fullName: true,
              createdAt: true,
            },
          },
          documents: true,
        },
        orderBy: {
          createdAt: 'desc',
        },
        skip,
        take: limit,
      }),
      this.prisma.organizerProfile.count({ where }),
    ]);

    return buildPaginatedResponse(organizers, total, page, limit);
  }

  async getOrganizerDetail(organizerId: string) {
    const organizer = await this.prisma.organizerProfile.findUnique({
      where: {
        id: organizerId,
      },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            fullName: true,
            createdAt: true,
            emailVerified: true,
            role: true,
          },
        },
        documents: true,
      },
    });

    if (!organizer) {
      throw new NotFoundException('Organizer application not found');
    }

    return organizer;
  }

  async approveDocument(documentId: string, actorId?: string) {
    const doc = await this.prisma.organizerDocument.findUnique({
      where: { id: documentId },
    });

    if (!doc) {
      throw new NotFoundException('Document not found');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await tx.organizerDocument.update({
        where: { id: documentId },
        data: {
          status: 'APPROVED',
          rejectionReason: null,
        },
      });

      await this.auditLogs.log(
        actorId ?? null,
        'APPROVE_DOCUMENT',
        'OrganizerDocument',
        documentId,
        { type: doc.type, organizerId: doc.organizerId },
        tx,
      );

      return result;
    });

    return {
      message: 'Document approved successfully',
      document: updated,
    };
  }

  async rejectDocument(
    documentId: string,
    rejectionReason: string,
    actorId?: string,
  ) {
    if (!rejectionReason || !rejectionReason.trim()) {
      throw new BadRequestException('Rejection reason is required');
    }

    const doc = await this.prisma.organizerDocument.findUnique({
      where: { id: documentId },
    });

    if (!doc) {
      throw new NotFoundException('Document not found');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await tx.organizerDocument.update({
        where: { id: documentId },
        data: {
          status: 'REJECTED',
          rejectionReason: rejectionReason.trim(),
        },
      });

      await this.auditLogs.log(
        actorId ?? null,
        'REJECT_DOCUMENT',
        'OrganizerDocument',
        documentId,
        {
          type: doc.type,
          organizerId: doc.organizerId,
          reason: rejectionReason.trim(),
        },
        tx,
      );

      return result;
    });

    return {
      message: 'Document rejected successfully',
      document: updated,
    };
  }

  async approveOrganizer(organizerId: string, actorId?: string) {
    const organizer = await this.prisma.organizerProfile.findUnique({
      where: {
        id: organizerId,
      },
      include: {
        documents: true,
      },
    });

    if (!organizer) {
      throw new NotFoundException('Organizer application not found');
    }

    if (organizer.status === 'APPROVED') {
      throw new ConflictException('Organizer is already approved');
    }

    if (organizer.status === 'REJECTED') {
      throw new ConflictException('Rejected application cannot be approved');
    }

    // Require all documents to be APPROVED before approving the organizer
    const unapprovedDocs = organizer.documents.filter(
      (d) => d.status !== 'APPROVED',
    );
    if (unapprovedDocs.length > 0) {
      throw new ConflictException(
        `Cannot approve organizer. ${unapprovedDocs.length} document(s) have not been approved yet.`,
      );
    }

    const updatedOrganizer = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.organizerProfile.update({
        where: {
          id: organizerId,
        },
        data: {
          status: 'APPROVED',
          rejectionReason: null,
        },
      });

      await this.auditLogs.log(
        actorId ?? null,
        'APPROVE',
        'OrganizerProfile',
        organizerId,
        { organizationName: organizer.organizationName },
        tx,
      );

      return updated;
    });

    return {
      message: 'Organizer approved successfully',
      organizer: updatedOrganizer,
    };
  }

  async rejectOrganizer(
    organizerId: string,
    rejectionReason: string,
    actorId?: string,
  ) {
    if (!rejectionReason || !rejectionReason.trim()) {
      throw new BadRequestException('Rejection reason is required');
    }

    const organizer = await this.prisma.organizerProfile.findUnique({
      where: {
        id: organizerId,
      },
    });

    if (!organizer) {
      throw new NotFoundException('Organizer application not found');
    }

    if (organizer.status === 'APPROVED') {
      throw new ConflictException('Approved organizer cannot be rejected');
    }

    if (organizer.status === 'REJECTED') {
      throw new ConflictException('Organizer is already rejected');
    }

    const updatedOrganizer = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.organizerProfile.update({
        where: {
          id: organizerId,
        },
        data: {
          status: 'REJECTED',
          rejectionReason: rejectionReason.trim(),
        },
      });

      await this.auditLogs.log(
        actorId ?? null,
        'REJECT',
        'OrganizerProfile',
        organizerId,
        {
          organizationName: organizer.organizationName,
          reason: rejectionReason.trim(),
        },
        tx,
      );

      return updated;
    });

    return {
      message: 'Organizer rejected successfully',
      organizer: updatedOrganizer,
    };
  }

  private async verifyApprovedOrganizer(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { organizerProfile: true },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (!user.organizerProfile || user.organizerProfile.status !== 'APPROVED') {
      throw new ForbiddenException(
        'Your organizer account has not been approved',
      );
    }

    return user;
  }

  private async computeOrganizerFinancials(userId: string) {
    const [paidOrderItems, refunds] = await Promise.all([
      this.prisma.orderItem.findMany({
        where: {
          order: { paymentStatus: 'PAID' },
          ticketType: { event: { organizerId: userId } },
        },
        select: {
          id: true,
          quantity: true,
          price: true,
          createdAt: true,
          order: {
            select: {
              id: true,
              orderNumber: true,
              createdAt: true,
              user: {
                select: {
                  id: true,
                  fullName: true,
                  email: true,
                },
              },
            },
          },
          ticketType: {
            select: {
              id: true,
              name: true,
              eventId: true,
              event: {
                select: {
                  id: true,
                  title: true,
                },
              },
            },
          },
          issuedTickets: {
            select: {
              id: true,
              isRefunded: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.refund.findMany({
        where: {
          event: { organizerId: userId },
        },
        select: {
          id: true,
          orderId: true,
          eventId: true,
          type: true,
          status: true,
          originalAmount: true,
          deductionAmount: true,
          amount: true,
          createdAt: true,
          succeededAt: true,
        },
      }),
    ]);

    let grossRevenueDec = new Prisma.Decimal(0);
    let successfulRefundsDec = new Prisma.Decimal(0);
    let successfulRefundsOriginalDec = new Prisma.Decimal(0);
    let successfulRefundsDeductionDec = new Prisma.Decimal(0);
    let pendingRefundsAmountDec = new Prisma.Decimal(0);
    let processingRefundsAmountDec = new Prisma.Decimal(0);

    let totalRefundRequests = 0;
    let pendingRefundsCount = 0;
    let succeededRefundsCount = 0;
    let rejectedOrFailedRefundsCount = 0;

    const succeededOrderEventKeys = new Set<string>();
    const latestRefundStatusByOrderEvent = new Map<string, RefundStatus>();

    type EventFinancialAcc = {
      grossRevenue: Prisma.Decimal;
      successfulRefunds: Prisma.Decimal;
      successfulRefundsOriginal: Prisma.Decimal;
      successfulRefundsDeduction: Prisma.Decimal;
      pendingRefundsAmount: Prisma.Decimal;
      grossTicketsSold: number;
      activeTicketsSold: number;
      refundedTicketsCount: number;
      refundRequestsCount: number;
    };

    const eventMap = new Map<string, EventFinancialAcc>();
    const ensureEventAcc = (evtId: string): EventFinancialAcc => {
      let acc = eventMap.get(evtId);
      if (!acc) {
        acc = {
          grossRevenue: new Prisma.Decimal(0),
          successfulRefunds: new Prisma.Decimal(0),
          successfulRefundsOriginal: new Prisma.Decimal(0),
          successfulRefundsDeduction: new Prisma.Decimal(0),
          pendingRefundsAmount: new Prisma.Decimal(0),
          grossTicketsSold: 0,
          activeTicketsSold: 0,
          refundedTicketsCount: 0,
          refundRequestsCount: 0,
        };
        eventMap.set(evtId, acc);
      }
      return acc;
    };

    const monthlyMap = new Map<
      string,
      {
        grossRevenue: Prisma.Decimal;
        successfulRefunds: Prisma.Decimal;
        ticketsSold: number;
        refundedTickets: number;
      }
    >();

    // Seed last 6 months cleanly in chronological order
    const now = new Date();
    const monthKeys: string[] = [];
    for (let offset = 5; offset >= 0; offset--) {
      const d = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - offset, 1),
      );
      const key = getMonthKey(d);
      monthKeys.push(key);
      monthlyMap.set(key, {
        grossRevenue: new Prisma.Decimal(0),
        successfulRefunds: new Prisma.Decimal(0),
        ticketsSold: 0,
        refundedTickets: 0,
      });
    }

    const statusPriority: Record<RefundStatus, number> = {
      SUCCEEDED: 7,
      PROCESSING: 6,
      APPROVED: 5,
      PENDING_APPROVAL: 4,
      PENDING: 3,
      REJECTED: 2,
      FAILED: 1,
    };

    for (const refund of refunds) {
      totalRefundRequests += 1;
      const evtAcc = ensureEventAcc(refund.eventId);
      evtAcc.refundRequestsCount += 1;

      const orderEventKey = `${refund.orderId}:${refund.eventId}`;
      const existingStatus = latestRefundStatusByOrderEvent.get(orderEventKey);
      if (
        !existingStatus ||
        statusPriority[refund.status] > statusPriority[existingStatus]
      ) {
        latestRefundStatusByOrderEvent.set(orderEventKey, refund.status);
      }

      const refundPayout = new Prisma.Decimal(refund.amount);
      const refundOriginal = new Prisma.Decimal(refund.originalAmount);
      const refundDeduction = new Prisma.Decimal(refund.deductionAmount);

      if (refund.status === RefundStatus.SUCCEEDED) {
        succeededRefundsCount += 1;
        succeededOrderEventKeys.add(orderEventKey);

        successfulRefundsDec = successfulRefundsDec.add(refundPayout);
        successfulRefundsOriginalDec =
          successfulRefundsOriginalDec.add(refundOriginal);
        successfulRefundsDeductionDec =
          successfulRefundsDeductionDec.add(refundDeduction);

        evtAcc.successfulRefunds = evtAcc.successfulRefunds.add(refundPayout);
        evtAcc.successfulRefundsOriginal =
          evtAcc.successfulRefundsOriginal.add(refundOriginal);
        evtAcc.successfulRefundsDeduction =
          evtAcc.successfulRefundsDeduction.add(refundDeduction);

        const refundMonth = getMonthKey(refund.succeededAt ?? refund.createdAt);
        const mAcc = monthlyMap.get(refundMonth);
        if (mAcc) {
          mAcc.successfulRefunds = mAcc.successfulRefunds.add(refundPayout);
        }
      } else if (
        refund.status === RefundStatus.PENDING ||
        refund.status === RefundStatus.PENDING_APPROVAL ||
        refund.status === RefundStatus.APPROVED ||
        refund.status === RefundStatus.PROCESSING
      ) {
        pendingRefundsCount += 1;
        pendingRefundsAmountDec = pendingRefundsAmountDec.add(refundPayout);
        if (
          refund.status === RefundStatus.APPROVED ||
          refund.status === RefundStatus.PROCESSING
        ) {
          processingRefundsAmountDec =
            processingRefundsAmountDec.add(refundPayout);
        }
        evtAcc.pendingRefundsAmount =
          evtAcc.pendingRefundsAmount.add(refundPayout);
      } else if (
        refund.status === RefundStatus.REJECTED ||
        refund.status === RefundStatus.FAILED
      ) {
        rejectedOrFailedRefundsCount += 1;
      }
    }

    let grossTicketsSold = 0;
    let activeTicketsSold = 0;
    let refundedTicketsCount = 0;
    const distinctPaidOrderIds = new Set<string>();
    const activePaidOrderIds = new Set<string>();

    const enrichedSales = paidOrderItems.map((item) => {
      const eventId = item.ticketType.event?.id ?? item.ticketType.eventId;
      const orderEventKey = `${item.order.id}:${eventId}`;
      const itemGross = new Prisma.Decimal(item.price).mul(item.quantity);

      grossRevenueDec = grossRevenueDec.add(itemGross);
      grossTicketsSold += item.quantity;
      distinctPaidOrderIds.add(item.order.id);

      const hasIssuedTickets =
        Array.isArray(item.issuedTickets) && item.issuedTickets.length > 0;
      const itemRefundedQty = hasIssuedTickets
        ? item.issuedTickets.filter((t) => t.isRefunded).length
        : succeededOrderEventKeys.has(orderEventKey)
          ? item.quantity
          : 0;
      const itemActiveQty = Math.max(0, item.quantity - itemRefundedQty);

      activeTicketsSold += itemActiveQty;
      refundedTicketsCount += itemRefundedQty;

      if (itemActiveQty > 0) {
        activePaidOrderIds.add(item.order.id);
      }

      if (eventId) {
        const evtAcc = ensureEventAcc(eventId);
        evtAcc.grossRevenue = evtAcc.grossRevenue.add(itemGross);
        evtAcc.grossTicketsSold += item.quantity;
        evtAcc.activeTicketsSold += itemActiveQty;
        evtAcc.refundedTicketsCount += itemRefundedQty;
      }

      const saleMonth = getMonthKey(item.order.createdAt ?? item.createdAt);
      const mAcc = monthlyMap.get(saleMonth);
      if (mAcc) {
        mAcc.grossRevenue = mAcc.grossRevenue.add(itemGross);
        mAcc.ticketsSold += itemActiveQty;
        mAcc.refundedTickets += itemRefundedQty;
      }

      return {
        orderId: item.order.id,
        orderNumber: item.order.orderNumber,
        buyerName: item.order.user.fullName,
        buyerEmail: item.order.user.email,
        ticketName: item.ticketType.name,
        eventId,
        eventTitle: item.ticketType.event.title,
        quantity: item.quantity,
        activeQuantity: itemActiveQty,
        refundedQuantity: itemRefundedQty,
        refundStatus: latestRefundStatusByOrderEvent.get(orderEventKey) ?? null,
        totalAmount: toMoneyNumber(itemGross),
        createdAt: item.createdAt,
      };
    });

    const netRevenueDec = grossRevenueDec.sub(successfulRefundsDec);

    const monthlySeries = monthKeys.map((key) => {
      const m = monthlyMap.get(key)!;
      return {
        month: key,
        grossRevenue: toMoneyNumber(m.grossRevenue),
        successfulRefunds: toMoneyNumber(m.successfulRefunds),
        netRevenue: toMoneyNumber(m.grossRevenue.sub(m.successfulRefunds)),
        ticketsSold: m.ticketsSold,
        refundedTickets: m.refundedTickets,
      };
    });

    return {
      grossRevenue: toMoneyNumber(grossRevenueDec),
      successfulRefunds: toMoneyNumber(successfulRefundsDec),
      successfulRefundsOriginal: toMoneyNumber(successfulRefundsOriginalDec),
      successfulRefundsDeduction: toMoneyNumber(successfulRefundsDeductionDec),
      netRevenue: toMoneyNumber(netRevenueDec),
      pendingRefundsAmount: toMoneyNumber(pendingRefundsAmountDec),
      processingRefundsAmount: toMoneyNumber(processingRefundsAmountDec),
      totalRefundRequests,
      pendingRefundsCount,
      succeededRefundsCount,
      rejectedOrFailedRefundsCount,
      paidOrdersCount: distinctPaidOrderIds.size,
      activePaidOrdersCount: activePaidOrderIds.size,
      totalTicketsSold: activeTicketsSold,
      grossTicketsSold,
      refundedTicketsCount,
      eventMap,
      monthlySeries,
      recentSales: enrichedSales.slice(0, 10),
    };
  }

  async getOrganizerDashboard(userId: string) {
    const user = await this.verifyApprovedOrganizer(userId);

    const [
      totalEvents,
      publishedEvents,
      pendingEvents,
      draftEvents,
      rejectedEvents,
      financials,
      checkedInCount,
      upcomingEvents,
      draftsNeedingAttention,
      rejectedNeedingAttention,
    ] = await Promise.all([
      this.prisma.event.count({ where: { organizerId: userId } }),
      this.prisma.event.count({
        where: { organizerId: userId, status: 'PUBLISHED' },
      }),
      this.prisma.event.count({
        where: { organizerId: userId, status: 'PENDING_REVIEW' },
      }),
      this.prisma.event.count({
        where: { organizerId: userId, status: 'DRAFT' },
      }),
      this.prisma.event.count({
        where: { organizerId: userId, status: 'REJECTED' },
      }),
      this.computeOrganizerFinancials(userId),
      this.prisma.issuedTicket.count({
        where: {
          isRedeemed: true,
          isCancelled: false,
          isRefunded: false,
          orderItem: {
            ticketType: { event: { organizerId: userId } },
            order: { paymentStatus: 'PAID' },
          },
        },
      }),
      this.prisma.event.findMany({
        where: {
          organizerId: userId,
          status: 'PUBLISHED',
        },
        include: {
          category: true,
          ticketTypes: {
            select: {
              id: true,
              name: true,
              quota: true,
              availableQuota: true,
            },
          },
        },
        orderBy: { startDatetime: 'asc' },
        take: 4,
      }),
      this.prisma.event.findMany({
        where: {
          organizerId: userId,
          status: 'DRAFT',
        },
        include: {
          category: true,
          ticketTypes: true,
        },
        orderBy: { updatedAt: 'desc' },
        take: 3,
      }),
      this.prisma.event.findMany({
        where: {
          organizerId: userId,
          status: 'REJECTED',
        },
        include: {
          category: true,
        },
        orderBy: { updatedAt: 'desc' },
        take: 3,
      }),
    ]);

    return {
      organizationName: user.organizerProfile!.organizationName,
      metrics: {
        totalEvents,
        publishedEvents,
        pendingEvents,
        draftEvents,
        rejectedEvents,
        paidOrdersCount: financials.paidOrdersCount,
        activePaidOrdersCount: financials.activePaidOrdersCount,
        totalTicketsSold: financials.totalTicketsSold,
        grossTicketsSold: financials.grossTicketsSold,
        refundedTicketsCount: financials.refundedTicketsCount,
        grossRevenue: financials.grossRevenue,
        successfulRefunds: financials.successfulRefunds,
        successfulRefundsOriginal: financials.successfulRefundsOriginal,
        successfulRefundsDeduction: financials.successfulRefundsDeduction,
        netRevenue: financials.netRevenue,
        pendingRefundsAmount: financials.pendingRefundsAmount,
        processingRefundsAmount: financials.processingRefundsAmount,
        totalRefundRequests: financials.totalRefundRequests,
        pendingRefundsCount: financials.pendingRefundsCount,
        succeededRefundsCount: financials.succeededRefundsCount,
        rejectedOrFailedRefundsCount: financials.rejectedOrFailedRefundsCount,
        checkedInAttendees: checkedInCount,
      },
      upcomingEvents: upcomingEvents.map((evt) => {
        const totalQuota = evt.ticketTypes.reduce(
          (acc, tt) => acc + tt.quota,
          0,
        );
        const availableQuota = evt.ticketTypes.reduce(
          (acc, tt) => acc + tt.availableQuota,
          0,
        );
        const sold = Math.max(0, totalQuota - availableQuota);
        return {
          id: evt.id,
          title: evt.title,
          coverImageUrl: evt.coverImageUrl,
          location: evt.location,
          startDatetime: evt.startDatetime,
          endDatetime: evt.endDatetime,
          category: evt.category.name,
          status: evt.status,
          totalQuota,
          soldQuota: sold,
        };
      }),
      actionItems: {
        drafts: draftsNeedingAttention.map((evt) => ({
          id: evt.id,
          title: evt.title,
          ticketTypesCount: evt.ticketTypes.length,
          updatedAt: evt.updatedAt,
        })),
        rejected: rejectedNeedingAttention.map((evt) => ({
          id: evt.id,
          title: evt.title,
          rejectionReason: evt.rejectionReason,
          updatedAt: evt.updatedAt,
        })),
      },
      recentSales: financials.recentSales,
    };
  }

  async getOrganizerAnalytics(userId: string) {
    const user = await this.verifyApprovedOrganizer(userId);

    const [financials, checkedInAttendees, events] = await Promise.all([
      this.computeOrganizerFinancials(userId),
      this.prisma.issuedTicket.count({
        where: {
          isRedeemed: true,
          isCancelled: false,
          isRefunded: false,
          orderItem: {
            ticketType: { event: { organizerId: userId } },
            order: { paymentStatus: 'PAID' },
          },
        },
      }),
      this.prisma.event.findMany({
        where: { organizerId: userId },
        include: {
          category: { select: { name: true } },
          ticketTypes: {
            select: {
              id: true,
              quota: true,
              availableQuota: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    const eventBreakdown = events.map((evt) => {
      const totalQuota = evt.ticketTypes.reduce((sum, tt) => sum + tt.quota, 0);
      const availableQuota = evt.ticketTypes.reduce(
        (sum, tt) => sum + tt.availableQuota,
        0,
      );
      const acc = financials.eventMap.get(evt.id);
      const grossRev = acc ? acc.grossRevenue : new Prisma.Decimal(0);
      const succRefunds = acc ? acc.successfulRefunds : new Prisma.Decimal(0);
      const pendRefunds = acc
        ? acc.pendingRefundsAmount
        : new Prisma.Decimal(0);
      const netRev = grossRev.sub(succRefunds);

      return {
        id: evt.id,
        title: evt.title,
        category: evt.category.name,
        status: evt.status,
        startDatetime: evt.startDatetime,
        totalQuota,
        availableQuota,
        activeTicketsSold: acc?.activeTicketsSold ?? 0,
        grossTicketsSold: acc?.grossTicketsSold ?? 0,
        refundedTicketsCount: acc?.refundedTicketsCount ?? 0,
        grossRevenue: toMoneyNumber(grossRev),
        successfulRefunds: toMoneyNumber(succRefunds),
        pendingRefundsAmount: toMoneyNumber(pendRefunds),
        netRevenue: toMoneyNumber(netRev),
        refundRequestsCount: acc?.refundRequestsCount ?? 0,
      };
    });

    return {
      organizationName: user.organizerProfile!.organizationName,
      metrics: {
        totalEvents: events.length,
        paidOrdersCount: financials.paidOrdersCount,
        activePaidOrdersCount: financials.activePaidOrdersCount,
        totalTicketsSold: financials.totalTicketsSold,
        grossTicketsSold: financials.grossTicketsSold,
        refundedTicketsCount: financials.refundedTicketsCount,
        grossRevenue: financials.grossRevenue,
        successfulRefunds: financials.successfulRefunds,
        successfulRefundsOriginal: financials.successfulRefundsOriginal,
        successfulRefundsDeduction: financials.successfulRefundsDeduction,
        netRevenue: financials.netRevenue,
        pendingRefundsAmount: financials.pendingRefundsAmount,
        processingRefundsAmount: financials.processingRefundsAmount,
        totalRefundRequests: financials.totalRefundRequests,
        pendingRefundsCount: financials.pendingRefundsCount,
        succeededRefundsCount: financials.succeededRefundsCount,
        rejectedOrFailedRefundsCount: financials.rejectedOrFailedRefundsCount,
        checkedInAttendees,
      },
      monthlySeries: financials.monthlySeries,
      eventBreakdown,
    };
  }

  async getOrganizerStaff(userId: string, eventId?: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { organizerProfile: true },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (!user.organizerProfile || user.organizerProfile.status !== 'APPROVED') {
      throw new ForbiddenException(
        'Your organizer account has not been approved',
      );
    }

    const eventWhere: Prisma.EventWhereInput = {
      organizerId: userId,
      ...(eventId ? { id: eventId } : {}),
    };

    const [activeAssignments, pendingInvitations] = await Promise.all([
      this.prisma.eventStaff.findMany({
        where: {
          event: eventWhere,
        },
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              email: true,
              avatar: true,
            },
          },
          event: {
            select: {
              id: true,
              title: true,
              status: true,
              startDatetime: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.staffInvitation.findMany({
        where: {
          activated: false,
          event: eventWhere,
        },
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              email: true,
              avatar: true,
            },
          },
          event: {
            select: {
              id: true,
              title: true,
              status: true,
              startDatetime: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    const activeList = activeAssignments.map((a) => ({
      id: a.id,
      type: 'ACTIVE' as const,
      assignmentId: a.id,
      eventId: a.event.id,
      eventTitle: a.event.title,
      eventStatus: a.event.status,
      startDatetime: a.event.startDatetime,
      userId: a.user.id,
      fullName: a.user.fullName,
      email: a.user.email,
      avatar: a.user.avatar,
      createdAt: a.createdAt,
    }));

    const pendingList = pendingInvitations.map((i) => ({
      id: i.id,
      type: 'PENDING' as const,
      invitationId: i.id,
      eventId: i.event.id,
      eventTitle: i.event.title,
      eventStatus: i.event.status,
      startDatetime: i.event.startDatetime,
      userId: i.user.id,
      fullName: i.user.fullName,
      email: i.user.email,
      avatar: i.user.avatar,
      createdAt: i.createdAt,
    }));

    return {
      active: activeList,
      pending: pendingList,
      totalCount: activeList.length + pendingList.length,
    };
  }
}

import { Test, TestingModule } from '@nestjs/testing';
import { OrganizerService } from './organizer.service';
import { PrismaService } from '../prisma/prisma.service';
import { CloudinaryService } from '../cloudinary/cloudinary.service';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';

describe('OrganizerService Admin Review', () => {
  let service: OrganizerService;
  let prisma: any;
  let auditLogs: any;

  beforeEach(async () => {
    prisma = {
      organizerProfile: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        count: jest.fn(),
        update: jest.fn(),
      },
      organizerDocument: {
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      user: {
        findUnique: jest.fn(),
      },
      event: {
        count: jest.fn(),
        findMany: jest.fn(),
      },
      orderItem: {
        findMany: jest.fn(),
      },
      refund: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      issuedTicket: {
        count: jest.fn(),
      },
      eventStaff: {
        findMany: jest.fn(),
      },
      staffInvitation: {
        findMany: jest.fn(),
      },
      $transaction: jest.fn((cb) => cb(prisma)),
    };

    auditLogs = {
      log: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OrganizerService,
        { provide: PrismaService, useValue: prisma },
        { provide: CloudinaryService, useValue: {} },
        { provide: AuditLogsService, useValue: auditLogs },
      ],
    }).compile();

    service = module.get<OrganizerService>(OrganizerService);
  });

  describe('approveOrganizer', () => {
    it('should throw ConflictException if documents are not all approved', async () => {
      prisma.organizerProfile.findUnique.mockResolvedValue({
        id: 'org-1',
        organizationName: 'Org Ltd',
        status: 'PENDING',
        documents: [
          { id: 'doc-1', status: 'APPROVED' },
          { id: 'doc-2', status: 'PENDING' },
        ],
      });

      await expect(service.approveOrganizer('org-1')).rejects.toThrow(
        ConflictException,
      );
    });

    it('should approve organizer when all documents are approved', async () => {
      prisma.organizerProfile.findUnique.mockResolvedValue({
        id: 'org-1',
        organizationName: 'Org Ltd',
        status: 'PENDING',
        documents: [
          { id: 'doc-1', status: 'APPROVED' },
          { id: 'doc-2', status: 'APPROVED' },
        ],
      });

      prisma.organizerProfile.update.mockResolvedValue({
        id: 'org-1',
        status: 'APPROVED',
      });

      const res = await service.approveOrganizer('org-1', 'admin-id');
      expect(res.message).toBe('Organizer approved successfully');
      expect(auditLogs.log).toHaveBeenCalledWith(
        'admin-id',
        'APPROVE',
        'OrganizerProfile',
        'org-1',
        expect.any(Object),
        expect.anything(),
      );
    });
  });

  describe('approveDocument', () => {
    it('should approve document and log audit', async () => {
      prisma.organizerDocument.findUnique.mockResolvedValue({
        id: 'doc-1',
        type: 'BUSINESS_LICENSE',
        organizerId: 'org-1',
      });

      prisma.organizerDocument.update.mockResolvedValue({
        id: 'doc-1',
        status: 'APPROVED',
      });

      const res = await service.approveDocument('doc-1', 'admin-id');
      expect(res.message).toBe('Document approved successfully');
      expect(auditLogs.log).toHaveBeenCalledWith(
        'admin-id',
        'APPROVE_DOCUMENT',
        'OrganizerDocument',
        'doc-1',
        expect.any(Object),
        expect.anything(),
      );
    });
  });

  describe('getOrganizerDashboard', () => {
    it('should throw NotFoundException if user does not exist', async () => {
      prisma.user.findUnique.mockResolvedValue(null);

      await expect(service.getOrganizerDashboard('user-none')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should throw ForbiddenException if user has no organizer profile or unapproved', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'u-1',
        organizerProfile: null,
      });

      await expect(service.getOrganizerDashboard('u-1')).rejects.toThrow(
        ForbiddenException,
      );

      prisma.user.findUnique.mockResolvedValue({
        id: 'u-1',
        organizerProfile: { status: 'PENDING' },
      });

      await expect(service.getOrganizerDashboard('u-1')).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('should return scoped organizer metrics, upcoming events, and sales', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'u-org',
        organizerProfile: {
          organizationName: 'Creative Fest',
          status: 'APPROVED',
        },
      });

      prisma.event.count
        .mockResolvedValueOnce(5) // total
        .mockResolvedValueOnce(3) // published
        .mockResolvedValueOnce(1) // pending
        .mockResolvedValueOnce(1) // draft
        .mockResolvedValueOnce(0); // rejected

      prisma.orderItem.findMany.mockResolvedValue([
        {
          id: 'item-1',
          quantity: 2,
          price: '50000',
          createdAt: new Date(),
          order: {
            id: 'ord-1',
            orderNumber: 'ORD-123',
            user: { fullName: 'Bob', email: 'bob@example.com' },
          },
          ticketType: {
            name: 'VIP',
            event: { id: 'evt-1', title: 'Summer Fest' },
          },
        },
      ]);

      prisma.issuedTicket.count.mockResolvedValue(2);

      prisma.event.findMany
        .mockResolvedValueOnce([
          {
            id: 'evt-1',
            title: 'Summer Fest',
            coverImageUrl: 'https://example.com/cover.jpg',
            location: 'Jakarta',
            startDatetime: new Date(),
            endDatetime: new Date(),
            category: { name: 'Music' },
            status: 'PUBLISHED',
            ticketTypes: [
              { id: 'tt-1', name: 'VIP', quota: 100, availableQuota: 98 },
            ],
          },
        ])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);

      const result = await service.getOrganizerDashboard('u-org');

      expect(result.organizationName).toBe('Creative Fest');
      expect(result.metrics.totalEvents).toBe(5);
      expect(result.metrics.publishedEvents).toBe(3);
      expect(result.metrics.totalTicketsSold).toBe(2);
      expect(result.metrics.grossRevenue).toBe(100000);
      expect(result.metrics.checkedInAttendees).toBe(2);
      expect(result.upcomingEvents).toHaveLength(1);
      expect(result.upcomingEvents[0].soldQuota).toBe(2);
      expect(result.recentSales).toHaveLength(1);
    });
  });

  describe('getOrganizerStaff', () => {
    it('should throw ForbiddenException if user has no approved organizer profile', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'u-1',
        organizerProfile: { status: 'PENDING' },
      });

      await expect(service.getOrganizerStaff('u-1')).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('should return active assignments and pending invitations scoped to organizer events', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'u-org',
        organizerProfile: { status: 'APPROVED' },
      });

      prisma.eventStaff.findMany.mockResolvedValue([
        {
          id: 'es-1',
          createdAt: new Date(),
          user: {
            id: 'u-staff',
            fullName: 'Staff Member',
            email: 'staff@example.com',
            avatar: null,
          },
          event: {
            id: 'evt-1',
            title: 'Rock Concert',
            status: 'PUBLISHED',
            startDatetime: new Date(),
          },
        },
      ]);

      prisma.staffInvitation.findMany.mockResolvedValue([
        {
          id: 'si-1',
          createdAt: new Date(),
          user: {
            id: 'u-inv',
            fullName: 'Invited Person',
            email: 'inv@example.com',
            avatar: null,
          },
          event: {
            id: 'evt-2',
            title: 'Jazz Fest',
            status: 'DRAFT',
            startDatetime: new Date(),
          },
        },
      ]);

      const result = await service.getOrganizerStaff('u-org');
      expect(result.active).toHaveLength(1);
      expect(result.active[0].type).toBe('ACTIVE');
      expect(result.active[0].fullName).toBe('Staff Member');
      expect(result.pending).toHaveLength(1);
      expect(result.pending[0].type).toBe('PENDING');
      expect(result.totalCount).toBe(2);
    });
  });

  describe('financial accuracy & refund deductions', () => {
    beforeEach(() => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'u-org',
        organizerProfile: {
          organizationName: 'Creative Fest',
          status: 'APPROVED',
        },
      });
      prisma.event.count.mockResolvedValue(2);
      prisma.issuedTicket.count.mockResolvedValue(1);
      prisma.event.findMany.mockResolvedValue([]);
    });

    it('should deduct only SUCCEEDED refunds (using actual payout after 5% deduction) and exclude PENDING/PROCESSING/REJECTED/FAILED', async () => {
      prisma.orderItem.findMany.mockResolvedValue([
        {
          id: 'oi-1',
          quantity: 2,
          price: '100000',
          createdAt: new Date(),
          order: {
            id: 'ord-1',
            orderNumber: 'ORD-001',
            createdAt: new Date(),
            user: { id: 'c-1', fullName: 'Alice', email: 'alice@test.com' },
          },
          ticketType: {
            id: 'tt-1',
            name: 'VIP',
            eventId: 'evt-1',
            event: { id: 'evt-1', title: 'Event A' },
          },
          issuedTickets: [
            { id: 't-1', isRefunded: true },
            { id: 't-2', isRefunded: true },
          ],
        },
        {
          id: 'oi-2',
          quantity: 1,
          price: '150000',
          createdAt: new Date(),
          order: {
            id: 'ord-2',
            orderNumber: 'ORD-002',
            createdAt: new Date(),
            user: { id: 'c-2', fullName: 'Bob', email: 'bob@test.com' },
          },
          ticketType: {
            id: 'tt-2',
            name: 'Regular',
            eventId: 'evt-1',
            event: { id: 'evt-1', title: 'Event A' },
          },
          issuedTickets: [{ id: 't-3', isRefunded: false }],
        },
        {
          id: 'oi-3',
          quantity: 1,
          price: '50000',
          createdAt: new Date(),
          order: {
            id: 'ord-3',
            orderNumber: 'ORD-003',
            createdAt: new Date(),
            user: { id: 'c-3', fullName: 'Carol', email: 'carol@test.com' },
          },
          ticketType: {
            id: 'tt-3',
            name: 'Early Bird',
            eventId: 'evt-2',
            event: { id: 'evt-2', title: 'Event B' },
          },
          issuedTickets: [{ id: 't-4', isRefunded: false }],
        },
      ]);

      prisma.refund.findMany.mockResolvedValue([
        {
          id: 'ref-succ',
          orderId: 'ord-1',
          eventId: 'evt-1',
          type: 'CUSTOMER_REQUEST',
          status: 'SUCCEEDED',
          originalAmount: '200000',
          deductionAmount: '10000',
          amount: '190000', // 95% payout after 5% deduction
          createdAt: new Date(),
          succeededAt: new Date(),
        },
        {
          id: 'ref-pending',
          orderId: 'ord-2',
          eventId: 'evt-1',
          type: 'CUSTOMER_REQUEST',
          status: 'PENDING_APPROVAL',
          originalAmount: '150000',
          deductionAmount: '7500',
          amount: '142500',
          createdAt: new Date(),
          succeededAt: null,
        },
        {
          id: 'ref-proc',
          orderId: 'ord-3',
          eventId: 'evt-2',
          type: 'EVENT_CANCELLATION',
          status: 'PROCESSING',
          originalAmount: '50000',
          deductionAmount: '0',
          amount: '50000',
          createdAt: new Date(),
          succeededAt: null,
        },
        {
          id: 'ref-rej',
          orderId: 'ord-x',
          eventId: 'evt-1',
          type: 'CUSTOMER_REQUEST',
          status: 'REJECTED',
          originalAmount: '100000',
          deductionAmount: '5000',
          amount: '95000',
          createdAt: new Date(),
          succeededAt: null,
        },
        {
          id: 'ref-fail',
          orderId: 'ord-y',
          eventId: 'evt-1',
          type: 'CUSTOMER_REQUEST',
          status: 'FAILED',
          originalAmount: '100000',
          deductionAmount: '5000',
          amount: '95000',
          createdAt: new Date(),
          succeededAt: null,
        },
      ]);

      const dash = await service.getOrganizerDashboard('u-org');

      // Gross = 200,000 + 150,000 + 50,000 = 400,000
      expect(dash.metrics.grossRevenue).toBe(400000);
      // Successful refunds = ONLY SUCCEEDED Refund.amount = 190,000
      expect(dash.metrics.successfulRefunds).toBe(190000);
      expect(dash.metrics.successfulRefundsOriginal).toBe(200000);
      expect(dash.metrics.successfulRefundsDeduction).toBe(10000);
      // Net = 400,000 - 190,000 = 210,000 (not reduced by pending/processing/rejected/failed)
      expect(dash.metrics.netRevenue).toBe(210000);
      expect(dash.metrics.pendingRefundsAmount).toBe(192500); // 142500 + 50000
      expect(dash.metrics.pendingRefundsCount).toBe(2);
      expect(dash.metrics.succeededRefundsCount).toBe(1);
      expect(dash.metrics.rejectedOrFailedRefundsCount).toBe(2);
      // Active tickets = 4 total issued - 2 refunded = 2
      expect(dash.metrics.grossTicketsSold).toBe(4);
      expect(dash.metrics.refundedTicketsCount).toBe(2);
      expect(dash.metrics.totalTicketsSold).toBe(2);
      expect(dash.metrics.paidOrdersCount).toBe(3);
      expect(dash.metrics.activePaidOrdersCount).toBe(2);
    });

    it('should isolate multi-event revenue & refunds accurately per event and avoid floating point drift', async () => {
      prisma.orderItem.findMany.mockResolvedValue([
        {
          id: 'oi-a',
          quantity: 3,
          price: '33333.33',
          createdAt: new Date(),
          order: {
            id: 'ord-multi',
            orderNumber: 'ORD-MULTI',
            createdAt: new Date(),
            user: { id: 'c-1', fullName: 'Dana', email: 'dana@test.com' },
          },
          ticketType: {
            id: 'tt-a',
            name: 'Pass A',
            eventId: 'evt-a',
            event: { id: 'evt-a', title: 'Owned Event A' },
          },
          issuedTickets: [
            { id: 'ta-1', isRefunded: true },
            { id: 'ta-2', isRefunded: true },
            { id: 'ta-3', isRefunded: true },
          ],
        },
        {
          id: 'oi-b',
          quantity: 2,
          price: '75000',
          createdAt: new Date(),
          order: {
            id: 'ord-multi',
            orderNumber: 'ORD-MULTI',
            createdAt: new Date(),
            user: { id: 'c-1', fullName: 'Dana', email: 'dana@test.com' },
          },
          ticketType: {
            id: 'tt-b',
            name: 'Pass B',
            eventId: 'evt-b',
            event: { id: 'evt-b', title: 'Owned Event B' },
          },
          issuedTickets: [
            { id: 'tb-1', isRefunded: false },
            { id: 'tb-2', isRefunded: false },
          ],
        },
      ]);

      prisma.refund.findMany.mockResolvedValue([
        {
          id: 'ref-a',
          orderId: 'ord-multi',
          eventId: 'evt-a',
          type: 'CUSTOMER_REQUEST',
          status: 'SUCCEEDED',
          originalAmount: '99999.99',
          deductionAmount: '5000.00',
          amount: '94999.99',
          createdAt: new Date(),
          succeededAt: new Date(),
        },
      ]);

      prisma.event.findMany.mockResolvedValue([
        {
          id: 'evt-a',
          title: 'Owned Event A',
          status: 'PUBLISHED',
          startDatetime: new Date(),
          category: { name: 'Music' },
          ticketTypes: [{ id: 'tt-a', quota: 50, availableQuota: 50 }],
        },
        {
          id: 'evt-b',
          title: 'Owned Event B',
          status: 'PUBLISHED',
          startDatetime: new Date(),
          category: { name: 'Art' },
          ticketTypes: [{ id: 'tt-b', quota: 50, availableQuota: 48 }],
        },
      ]);

      const analytics = await service.getOrganizerAnalytics('u-org');

      // 3 * 33333.33 + 150000 = 249999.99
      expect(analytics.metrics.grossRevenue).toBe(249999.99);
      expect(analytics.metrics.successfulRefunds).toBe(94999.99);
      expect(analytics.metrics.netRevenue).toBe(155000);

      const evtA = analytics.eventBreakdown.find((e) => e.id === 'evt-a')!;
      const evtB = analytics.eventBreakdown.find((e) => e.id === 'evt-b')!;
      expect(evtA.grossRevenue).toBe(99999.99);
      expect(evtA.successfulRefunds).toBe(94999.99);
      expect(evtA.netRevenue).toBe(5000);
      expect(evtA.activeTicketsSold).toBe(0);
      expect(evtA.refundedTicketsCount).toBe(3);

      expect(evtB.grossRevenue).toBe(150000);
      expect(evtB.successfulRefunds).toBe(0);
      expect(evtB.netRevenue).toBe(150000);
      expect(evtB.activeTicketsSold).toBe(2);
      expect(evtB.refundedTicketsCount).toBe(0);
    });
  });
});

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import {
  Role,
  SupportAbuseLabel,
  SupportTicketStatus,
} from '../../generated/prisma/client';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { PrismaService } from '../prisma/prisma.service';
import { SupportService } from './support.service';

interface MockPrismaService {
  user: {
    findUnique: jest.Mock;
    update: jest.Mock;
  };
  supportTicket: {
    create: jest.Mock;
    findUnique: jest.Mock;
    findUniqueOrThrow: jest.Mock;
    findMany: jest.Mock;
    count: jest.Mock;
    update: jest.Mock;
  };
  supportMessage: {
    create: jest.Mock;
    count: jest.Mock;
    groupBy: jest.Mock;
    updateMany: jest.Mock;
  };
  $transaction: jest.Mock;
}

describe('SupportService', () => {
  let service: SupportService;
  let prisma: MockPrismaService;
  let auditLogs: { log: jest.Mock };

  beforeEach(async () => {
    const mockPrisma: MockPrismaService = {
      user: {
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      supportTicket: {
        create: jest.fn(),
        findUnique: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        findMany: jest.fn(),
        count: jest.fn(),
        update: jest.fn(),
      },
      supportMessage: {
        create: jest.fn(),
        count: jest.fn(),
        groupBy: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      $transaction: jest.fn((cb: (tx: MockPrismaService) => unknown) =>
        cb(mockPrisma),
      ),
    };
    prisma = mockPrisma;

    auditLogs = {
      log: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SupportService,
        { provide: PrismaService, useValue: prisma },
        { provide: AuditLogsService, useValue: auditLogs },
      ],
    }).compile();

    service = module.get<SupportService>(SupportService);
  });

  describe('createTicket', () => {
    it('should allow regular users to create a support ticket', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'user-1',
        fullName: 'Alice',
        email: 'alice@test.com',
        role: Role.USER,
        isSuspended: false,
        organizerProfile: null,
      });

      const createdTicket = {
        id: 't-1',
        ticketNumber: 'SUP-20261204-ABC123',
        userId: 'user-1',
        title: 'Payment issue',
        description: 'My order stayed pending after bank transfer.',
        status: SupportTicketStatus.OPEN,
      };
      prisma.supportTicket.create.mockResolvedValue(createdTicket);

      const res = await service.createTicket('user-1', {
        title: '  Payment issue  ',
        description: 'My order stayed pending after bank transfer.',
      });

      expect(res.ticket).toEqual(createdTicket);
      expect(prisma.supportTicket.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId: 'user-1',
          title: 'Payment issue',
          status: SupportTicketStatus.OPEN,
          adminReadAt: null,
        }) as unknown,
      });
      expect(auditLogs.log).toHaveBeenCalledWith(
        'user-1',
        'CREATE_SUPPORT_TICKET',
        'SupportTicket',
        't-1',
        expect.any(Object),
        expect.anything(),
      );
    });

    it('should allow approved organizers (role USER) to create a support ticket', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'org-1',
        fullName: 'Organizer One',
        email: 'org@test.com',
        role: Role.USER,
        isSuspended: false,
        organizerProfile: { status: 'APPROVED', organizationName: 'FestCo' },
      });

      prisma.supportTicket.create.mockResolvedValue({
        id: 't-2',
        ticketNumber: 'SUP-20261204-DEF456',
        userId: 'org-1',
        title: 'Event approval question',
        description: 'Checking review SLA for my upcoming festival.',
        status: SupportTicketStatus.OPEN,
      });

      const res = await service.createTicket('org-1', {
        title: 'Event approval question',
        description: 'Checking review SLA for my upcoming festival.',
      });

      expect(res.ticket.userId).toBe('org-1');
    });

    it('should reject suspended accounts', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'user-1',
        isSuspended: true,
      });

      await expect(
        service.createTicket('user-1', {
          title: 'Help',
          description: 'Need help with my suspended account.',
        }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('should reject too-short sanitized title', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'user-1',
        isSuspended: false,
      });

      await expect(
        service.createTicket('user-1', {
          title: '  a  ',
          description: 'Valid description of at least ten chars.',
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('ownership enforcement', () => {
    it('should block another user from viewing ticket detail', async () => {
      prisma.supportTicket.findUnique.mockResolvedValue({
        id: 't-1',
        userId: 'owner-1',
        status: SupportTicketStatus.OPEN,
      });

      await expect(
        service.getMyTicketDetail('other-user', 't-1'),
      ).rejects.toThrow(ForbiddenException);
    });

    it('should block another user from sending a message', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'other-user',
        isSuspended: false,
      });
      prisma.supportTicket.findUnique.mockResolvedValue({
        id: 't-1',
        userId: 'owner-1',
        status: SupportTicketStatus.OPEN,
      });

      await expect(
        service.sendUserMessage('other-user', 't-1', { message: 'Hello' }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('should block another user from marking messages as read', async () => {
      prisma.supportTicket.findUnique.mockResolvedValue({
        id: 't-1',
        userId: 'owner-1',
        status: SupportTicketStatus.OPEN,
      });

      await expect(
        service.markUserMessagesRead('other-user', 't-1'),
      ).rejects.toThrow(ForbiddenException);
    });

    it('should throw NotFoundException for missing ticket', async () => {
      prisma.supportTicket.findUnique.mockResolvedValue(null);

      await expect(
        service.getMyTicketDetail('user-1', 'missing-id'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('messaging, status transitions, and unread tracking', () => {
    it('should block user messages on a RESOLVED ticket', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'user-1',
        isSuspended: false,
      });
      prisma.supportTicket.findUnique.mockResolvedValue({
        id: 't-1',
        userId: 'user-1',
        status: SupportTicketStatus.RESOLVED,
      });

      await expect(
        service.sendUserMessage('user-1', 't-1', { message: 'Still broken' }),
      ).rejects.toThrow(ConflictException);
    });

    it('should transition OPEN ticket to IN_PROGRESS when admin replies and mark user messages read', async () => {
      prisma.supportTicket.findUnique.mockResolvedValue({
        id: 't-1',
        ticketNumber: 'SUP-20261204-ABC123',
        status: SupportTicketStatus.OPEN,
      });
      prisma.supportMessage.create.mockResolvedValue({
        id: 'msg-1',
        senderRole: Role.ADMIN,
        message: 'We are looking into this now.',
      });
      prisma.supportTicket.update.mockResolvedValue({
        id: 't-1',
        status: SupportTicketStatus.IN_PROGRESS,
      });

      const res = await service.replyAdminTicket('admin-1', 't-1', {
        message: 'We are looking into this now.',
      });

      expect(res.ticketStatus).toBe(SupportTicketStatus.IN_PROGRESS);
      expect(prisma.supportMessage.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            senderId: 'admin-1',
            senderRole: Role.ADMIN,
          }) as unknown,
        }),
      );
      expect(prisma.supportMessage.updateMany).toHaveBeenCalledWith({
        where: {
          ticketId: 't-1',
          senderRole: { not: Role.ADMIN },
          readAt: null,
        },
        data: { readAt: expect.any(Date) as unknown },
      });
    });

    it('should block admin replies to a RESOLVED ticket', async () => {
      prisma.supportTicket.findUnique.mockResolvedValue({
        id: 't-1',
        ticketNumber: 'SUP-20261204-ABC123',
        status: SupportTicketStatus.RESOLVED,
      });

      await expect(
        service.replyAdminTicket('admin-1', 't-1', { message: 'Follow up' }),
      ).rejects.toThrow(ConflictException);
    });

    it('should calculate per-user unread counts from incoming ADMIN replies', async () => {
      prisma.supportMessage.count.mockResolvedValue(3);
      prisma.supportTicket.count.mockResolvedValue(2);
      prisma.user.findUnique.mockResolvedValue({
        supportFlagLabel: null,
        supportFlaggedAt: null,
        supportAlertDismissedAt: null,
      });

      const res = await service.getMyUnreadCount('user-1');

      expect(res).toEqual({
        unreadCount: 3,
        unreadTicketsCount: 2,
        supportFlagLabel: null,
        supportFlaggedAt: null,
        supportAlertDismissedAt: null,
        showSupportWarning: true,
      });
      expect(prisma.supportMessage.count).toHaveBeenCalledWith({
        where: {
          senderRole: Role.ADMIN,
          readAt: null,
          ticket: {
            userId: 'user-1',
            status: {
              notIn: [SupportTicketStatus.SPAM, SupportTicketStatus.TRASHED],
            },
          },
        },
      });
    });

    it('should mark incoming ADMIN messages read when user opens conversation', async () => {
      prisma.supportTicket.findUnique.mockResolvedValue({
        id: 't-1',
        userId: 'user-1',
        status: SupportTicketStatus.IN_PROGRESS,
      });
      prisma.supportMessage.updateMany.mockResolvedValue({ count: 2 });

      const res = await service.markUserMessagesRead('user-1', 't-1');

      expect(res.updatedCount).toBe(2);
      expect(prisma.supportMessage.updateMany).toHaveBeenCalledWith({
        where: {
          ticketId: 't-1',
          senderRole: Role.ADMIN,
          readAt: null,
        },
        data: { readAt: expect.any(Date) as unknown },
      });
    });

    it('should resolve ticket with timestamp and reject resolving twice', async () => {
      prisma.supportTicket.findUnique.mockResolvedValueOnce({
        id: 't-1',
        ticketNumber: 'SUP-20261204-ABC123',
        status: SupportTicketStatus.IN_PROGRESS,
      });
      prisma.supportTicket.update.mockResolvedValue({
        id: 't-1',
        status: SupportTicketStatus.RESOLVED,
        resolvedAt: new Date(),
        resolvedById: 'admin-1',
      });

      const resolved = await service.resolveTicket('admin-1', 't-1');
      expect(resolved.ticket.status).toBe(SupportTicketStatus.RESOLVED);

      prisma.supportTicket.findUnique.mockResolvedValueOnce({
        id: 't-1',
        ticketNumber: 'SUP-20261204-ABC123',
        status: SupportTicketStatus.RESOLVED,
      });

      await expect(service.resolveTicket('admin-1', 't-1')).rejects.toThrow(
        ConflictException,
      );
    });
  });

  describe('admin inbox and stats', () => {
    it('should return global support stats including unread counts', async () => {
      prisma.supportTicket.count
        .mockResolvedValueOnce(12)
        .mockResolvedValueOnce(4)
        .mockResolvedValueOnce(3)
        .mockResolvedValueOnce(5)
        .mockResolvedValueOnce(2)
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(6);
      prisma.supportMessage.count.mockResolvedValue(9);

      const stats = await service.getAdminStats();

      expect(stats).toEqual({
        totalTickets: 12,
        openTickets: 4,
        inProgressTickets: 3,
        resolvedTickets: 5,
        spamTickets: 2,
        trashedTickets: 1,
        unreadTickets: 6,
        unreadMessages: 9,
      });
    });

    it('should mark unread new ticket as hasUnread=true in admin list', async () => {
      prisma.supportTicket.findMany.mockResolvedValue([
        {
          id: 't-1',
          ticketNumber: 'SUP-20261204-111111',
          title: 'Cannot download ticket',
          description: 'QR code does not show.',
          status: SupportTicketStatus.OPEN,
          adminReadAt: null,
          lastMessageAt: new Date(),
          resolvedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          user: {
            id: 'org-1',
            fullName: 'Org User',
            email: 'org@test.com',
            avatar: null,
            role: Role.USER,
            organizerProfile: {
              status: 'APPROVED',
              organizationName: 'FestCo',
            },
          },
          messages: [],
          _count: { messages: 0 },
        },
      ]);
      prisma.supportTicket.count.mockResolvedValue(1);
      prisma.supportMessage.groupBy.mockResolvedValue([]);

      const res = await service.getAdminTickets({ page: 1, limit: 10 });

      expect(res.data[0].hasUnread).toBe(true);
      expect(res.data[0].unreadCount).toBe(1);
      expect(res.data[0].user.isOrganizer).toBe(true);
      expect(res.data[0].user.organizationName).toBe('FestCo');
    });
  });

  describe('spam, troll flagging, trash, and user warning alert', () => {
    it('should auto-label new tickets as potential spam when user is flagged', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'user-troll',
        fullName: 'Troll User',
        email: 'troll@test.com',
        role: Role.USER,
        isSuspended: false,
        supportFlagLabel: SupportAbuseLabel.TROLL,
        supportFlaggedAt: new Date(),
        organizerProfile: null,
      });

      const createdTicket = {
        id: 't-spam-1',
        ticketNumber: 'SUP-20261204-SPAM01',
        userId: 'user-troll',
        title: 'Joke ticket',
        description: 'Some fake nonsense report.',
        status: SupportTicketStatus.OPEN,
        isPotentialSpam: true,
        potentialSpamLabel: SupportAbuseLabel.TROLL,
      };
      prisma.supportTicket.create.mockResolvedValue(createdTicket);

      const res = await service.createTicket('user-troll', {
        title: 'Joke ticket',
        description: 'Some fake nonsense report.',
      });

      expect(prisma.supportTicket.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          isPotentialSpam: true,
          potentialSpamLabel: SupportAbuseLabel.TROLL,
        }) as unknown,
      });
      expect(res.ticket).not.toHaveProperty('isPotentialSpam');
      expect(res.ticket).not.toHaveProperty('potentialSpamLabel');
    });

    it('should allow admin to flag/unflag non-admin user and reject flagging admins', async () => {
      prisma.user.findUnique.mockResolvedValueOnce({
        id: 'admin-2',
        fullName: 'Another Admin',
        email: 'admin2@test.com',
        role: Role.ADMIN,
        supportFlagLabel: null,
      });

      await expect(
        service.setUserSupportFlag('admin-1', 'admin-2', {
          label: SupportAbuseLabel.SPAM,
        }),
      ).rejects.toThrow(BadRequestException);

      prisma.user.findUnique.mockResolvedValueOnce({
        id: 'user-1',
        fullName: 'Alice',
        email: 'alice@test.com',
        role: Role.USER,
        supportFlagLabel: null,
      });
      prisma.user.update.mockResolvedValue({
        id: 'user-1',
        fullName: 'Alice',
        email: 'alice@test.com',
        supportFlagLabel: SupportAbuseLabel.SPAM,
        supportFlaggedAt: new Date(),
      });

      const flagged = await service.setUserSupportFlag('admin-1', 'user-1', {
        label: SupportAbuseLabel.SPAM,
      });
      expect(flagged.user.supportFlagLabel).toBe(SupportAbuseLabel.SPAM);
    });

    it('should dismiss potential spam badge, move ticket to spam, trash, and restore', async () => {
      prisma.supportTicket.findUnique.mockResolvedValueOnce({
        id: 't-1',
        ticketNumber: 'SUP-1',
        isPotentialSpam: true,
        potentialSpamLabel: SupportAbuseLabel.SPAM,
      });
      prisma.supportTicket.update.mockResolvedValueOnce({
        id: 't-1',
        isPotentialSpam: false,
        potentialSpamLabel: null,
      });

      const dismissed = await service.dismissPotentialSpam('admin-1', 't-1');
      expect(dismissed.ticket.isPotentialSpam).toBe(false);

      prisma.supportTicket.findUnique.mockResolvedValueOnce({
        id: 't-1',
        ticketNumber: 'SUP-1',
        status: SupportTicketStatus.OPEN,
      });
      prisma.supportTicket.update.mockResolvedValueOnce({
        id: 't-1',
        status: SupportTicketStatus.SPAM,
      });
      const spammed = await service.moveTicketToSpam('admin-1', 't-1');
      expect(spammed.ticket.status).toBe(SupportTicketStatus.SPAM);

      prisma.supportTicket.findUnique.mockResolvedValueOnce({
        id: 't-1',
        ticketNumber: 'SUP-1',
        status: SupportTicketStatus.SPAM,
      });
      prisma.supportTicket.update.mockResolvedValueOnce({
        id: 't-1',
        status: SupportTicketStatus.TRASHED,
      });
      const trashed = await service.trashTicket('admin-1', 't-1');
      expect(trashed.ticket.status).toBe(SupportTicketStatus.TRASHED);

      prisma.supportTicket.findUnique
        .mockResolvedValueOnce({
          id: 't-1',
          status: SupportTicketStatus.TRASHED,
        })
        .mockResolvedValueOnce({
          id: 't-1',
          ticketNumber: 'SUP-1',
          status: SupportTicketStatus.TRASHED,
        });
      prisma.supportTicket.update.mockResolvedValueOnce({
        id: 't-1',
        status: SupportTicketStatus.OPEN,
      });
      const restored = await service.restoreTicket('admin-1', 't-1');
      expect(restored.ticket.status).toBe(SupportTicketStatus.OPEN);
    });

    it('should track warning alert state and allow user to dismiss it', async () => {
      const flaggedAt = new Date('2026-12-04T10:00:00Z');
      const dismissedEarlier = new Date('2026-12-04T09:00:00Z');

      prisma.supportMessage.count.mockResolvedValue(1);
      prisma.supportTicket.count.mockResolvedValue(1);
      prisma.user.findUnique.mockResolvedValue({
        supportFlagLabel: SupportAbuseLabel.TROLL,
        supportFlaggedAt: flaggedAt,
        supportAlertDismissedAt: dismissedEarlier,
      });

      const status = await service.getMyUnreadCount('user-1');
      expect(status.showSupportWarning).toBe(true);
      expect(status.supportFlagLabel).toBe(SupportAbuseLabel.TROLL);

      prisma.user.findUnique.mockResolvedValue({
        id: 'user-1',
        fullName: 'Alice',
        email: 'alice@test.com',
        role: Role.USER,
        isSuspended: false,
        supportFlagLabel: SupportAbuseLabel.TROLL,
        supportFlaggedAt: flaggedAt,
        organizerProfile: null,
      });
      prisma.user.update.mockResolvedValue({
        supportAlertDismissedAt: new Date('2026-12-04T11:00:00Z'),
      });

      const dismissed = await service.dismissMySupportAlert('user-1');
      expect(dismissed.supportAlertDismissedAt).toBeTruthy();
    });
  });
});

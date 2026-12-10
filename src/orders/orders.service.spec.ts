import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Prisma } from '../../generated/prisma/client';
import { PaymentsService } from '../payments/payments.service';
import { PrismaService } from '../prisma/prisma.service';
import { OrdersService } from './orders.service';
import { computeNikHmac, decryptNik } from './nik-crypto.util';

const TEST_NIK = '3201234567890001';
const TEST_NIK_ALT = '3201234567890002';

describe('OrdersService', () => {
  let service: OrdersService;

  const mockUser = {
    id: 'user-1',
    email: 'test@example.com',
    fullName: 'Test User',
    password: 'hashed',
    role: 'USER',
    emailVerified: true,
    isSuspended: false,
  };

  const futureDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

  const mockTicketTypeA = {
    id: 'tt-a',
    eventId: 'event-1',
    name: 'Regular',
    price: new Prisma.Decimal(100000),
    quota: 100,
    availableQuota: 50,
    event: {
      id: 'event-1',
      status: 'PUBLISHED',
      endDatetime: futureDate,
    },
  };

  const mockTicketTypeB = {
    id: 'tt-b',
    eventId: 'event-1',
    name: 'VIP',
    price: new Prisma.Decimal(250000),
    quota: 50,
    availableQuota: 20,
    event: {
      id: 'event-1',
      status: 'PUBLISHED',
      endDatetime: futureDate,
    },
  };

  const mockTx = {
    $executeRaw: jest.fn(),
    ticketType: {
      findUnique: jest.fn(),
      updateMany: jest.fn(),
    },
    order: {
      findMany: jest.fn(),
      create: jest.fn(),
    },
  };

  const mockPrisma = {
    user: { findUnique: jest.fn() },
    order: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      count: jest.fn(),
      create: jest.fn(),
    },
    orderItem: { findMany: jest.fn() },
    ticketType: { update: jest.fn() },
    $transaction: jest.fn(),
  };

  const mockPayments = {
    createPaymentSession: jest.fn(),
  };

  beforeEach(async () => {
    process.env.JWT_SECRET = 'test-jwt-secret-for-nik-crypto';
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OrdersService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: PaymentsService, useValue: mockPayments },
      ],
    }).compile();

    service = module.get<OrdersService>(OrdersService);
    jest.clearAllMocks();
    mockTx.$executeRaw.mockResolvedValue(1);
    mockTx.order.findMany.mockResolvedValue([]);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('createOrder - multi-item', () => {
    it('should create order with multiple ticket types', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(mockUser);
      mockPrisma.order.findUnique.mockResolvedValue(null);

      const createdOrder = {
        id: 'order-1',
        orderNumber: 'ORD-20261023-ABCD1234',
        userId: 'user-1',
        totalAmount: new Prisma.Decimal(350000),
        paymentStatus: 'PENDING',
        paymentUrl: null,
        idempotencyKey: null,
        requestFingerprint: null,
        orderItems: [
          {
            ticketTypeId: 'tt-a',
            quantity: 1,
            price: new Prisma.Decimal(100000),
            ticketType: mockTicketTypeA,
          },
          {
            ticketTypeId: 'tt-b',
            quantity: 1,
            price: new Prisma.Decimal(250000),
            ticketType: mockTicketTypeB,
          },
        ],
      };

      mockPrisma.$transaction.mockImplementation(
        async (cb: (tx: typeof mockTx) => Promise<unknown>) => {
          mockTx.ticketType.findUnique
            .mockResolvedValueOnce(mockTicketTypeA)
            .mockResolvedValueOnce(mockTicketTypeB);
          mockTx.ticketType.updateMany.mockResolvedValue({ count: 1 });
          mockTx.order.create.mockResolvedValue(createdOrder);
          return cb(mockTx);
        },
      );

      mockPayments.createPaymentSession.mockResolvedValue({
        paymentSessionId: 'ps-1',
        paymentUrl: 'https://pay.xendit.co/test',
      });

      const updatedOrder = {
        ...createdOrder,
        paymentUrl: 'https://pay.xendit.co/test',
        pgTransactionId: 'ps-1',
      };
      mockPrisma.order.update.mockResolvedValue(updatedOrder);

      const result = await service.createOrder('user-1', {
        items: [
          { ticketTypeId: 'tt-a', quantity: 1 },
          { ticketTypeId: 'tt-b', quantity: 1 },
        ],
        nik: TEST_NIK,
      });

      expect(result.message).toBe('Order created successfully');
      expect(result.paymentUrl).toBe('https://pay.xendit.co/test');
      expect(mockTx.ticketType.updateMany).toHaveBeenCalledTimes(2);
      expect(mockTx.$executeRaw).toHaveBeenCalledTimes(1);
      expect(mockTx.order.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            identity: {
              create: {
                nikEncrypted: expect.stringMatching(/^v1:/),
                nikHmac: computeNikHmac(TEST_NIK),
              },
            },
          }),
        }),
      );
      const createArg = mockTx.order.create.mock.calls[0][0];
      expect(createArg.data.identity.create.nikEncrypted).not.toContain(
        TEST_NIK,
      );
      expect(decryptNik(createArg.data.identity.create.nikEncrypted)).toBe(
        TEST_NIK,
      );
    });

    it('should reject duplicate ticket types in items', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(mockUser);
      mockPrisma.order.findUnique.mockResolvedValue(null);

      await expect(
        service.createOrder('user-1', {
          items: [
            { ticketTypeId: 'tt-a', quantity: 1 },
            { ticketTypeId: 'tt-a', quantity: 2 },
          ],
          nik: TEST_NIK,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('should reject ticket types from different events', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(mockUser);
      mockPrisma.order.findUnique.mockResolvedValue(null);

      const ticketTypeOtherEvent = {
        ...mockTicketTypeB,
        eventId: 'event-2',
        event: { ...mockTicketTypeB.event, id: 'event-2' },
      };

      mockPrisma.$transaction.mockImplementation(
        async (cb: (tx: typeof mockTx) => Promise<unknown>) => {
          mockTx.ticketType.findUnique
            .mockResolvedValueOnce(mockTicketTypeA)
            .mockResolvedValueOnce(ticketTypeOtherEvent);
          return cb(mockTx);
        },
      );

      await expect(
        service.createOrder('user-1', {
          items: [
            { ticketTypeId: 'tt-a', quantity: 1 },
            { ticketTypeId: 'tt-b', quantity: 1 },
          ],
          nik: TEST_NIK,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('should reject if ticket type not found', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(mockUser);
      mockPrisma.order.findUnique.mockResolvedValue(null);

      mockPrisma.$transaction.mockImplementation(
        async (cb: (tx: typeof mockTx) => Promise<unknown>) => {
          mockTx.ticketType.findUnique.mockResolvedValueOnce(null);
          return cb(mockTx);
        },
      );

      await expect(
        service.createOrder('user-1', {
          items: [{ ticketTypeId: 'tt-nonexist', quantity: 1 }],
          nik: TEST_NIK,
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it('should reject unpublished event', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(mockUser);
      mockPrisma.order.findUnique.mockResolvedValue(null);

      const draftTicket = {
        ...mockTicketTypeA,
        event: { ...mockTicketTypeA.event, status: 'DRAFT' },
      };

      mockPrisma.$transaction.mockImplementation(
        async (cb: (tx: typeof mockTx) => Promise<unknown>) => {
          mockTx.ticketType.findUnique.mockResolvedValueOnce(draftTicket);
          return cb(mockTx);
        },
      );

      await expect(
        service.createOrder('user-1', {
          items: [{ ticketTypeId: 'tt-a', quantity: 1 }],
          nik: TEST_NIK,
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('should reject ended event', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(mockUser);
      mockPrisma.order.findUnique.mockResolvedValue(null);

      const endedTicket = {
        ...mockTicketTypeA,
        event: {
          ...mockTicketTypeA.event,
          endDatetime: new Date(Date.now() - 1000),
        },
      };

      mockPrisma.$transaction.mockImplementation(
        async (cb: (tx: typeof mockTx) => Promise<unknown>) => {
          mockTx.ticketType.findUnique.mockResolvedValueOnce(endedTicket);
          return cb(mockTx);
        },
      );

      await expect(
        service.createOrder('user-1', {
          items: [{ ticketTypeId: 'tt-a', quantity: 1 }],
          nik: TEST_NIK,
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('should reject insufficient quota', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(mockUser);
      mockPrisma.order.findUnique.mockResolvedValue(null);

      mockPrisma.$transaction.mockImplementation(
        async (cb: (tx: typeof mockTx) => Promise<unknown>) => {
          mockTx.ticketType.findUnique.mockResolvedValueOnce(mockTicketTypeA);
          mockTx.ticketType.updateMany.mockResolvedValue({ count: 0 });
          return cb(mockTx);
        },
      );

      await expect(
        service.createOrder('user-1', {
          items: [{ ticketTypeId: 'tt-a', quantity: 4 }],
          nik: TEST_NIK,
        }),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('createOrder - NIK 4-ticket limit per event', () => {
    it('should reject invalid NIK format', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(mockUser);

      await expect(
        service.createOrder('user-1', {
          items: [{ ticketTypeId: 'tt-a', quantity: 1 }],
          nik: '12345',
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.createOrder('user-1', {
          items: [{ ticketTypeId: 'tt-a', quantity: 1 }],
          nik: '320123456789000A',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('should reject purchasing more than 4 tickets in a single order', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(mockUser);
      mockPrisma.order.findUnique.mockResolvedValue(null);

      mockPrisma.$transaction.mockImplementation(
        async (cb: (tx: typeof mockTx) => Promise<unknown>) => {
          mockTx.ticketType.findUnique
            .mockResolvedValueOnce(mockTicketTypeA)
            .mockResolvedValueOnce(mockTicketTypeB);
          mockTx.order.findMany.mockResolvedValueOnce([]);
          return cb(mockTx);
        },
      );

      await expect(
        service.createOrder('user-1', {
          items: [
            { ticketTypeId: 'tt-a', quantity: 3 },
            { ticketTypeId: 'tt-b', quantity: 2 },
          ],
          nik: TEST_NIK,
        }),
      ).rejects.toThrow(ConflictException);

      expect(mockTx.ticketType.updateMany).not.toHaveBeenCalled();
    });

    it('should allow up to 4 tickets across variations/orders and reject the 5th for same NIK', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(mockUser);
      mockPrisma.order.findUnique.mockResolvedValue(null);

      mockPrisma.$transaction.mockImplementation(
        async (cb: (tx: typeof mockTx) => Promise<unknown>) => {
          mockTx.ticketType.findUnique.mockResolvedValueOnce(mockTicketTypeB);
          mockTx.order.findMany.mockResolvedValueOnce([
            { id: 'ord-paid', orderItems: [{ quantity: 2 }] },
            { id: 'ord-pending', orderItems: [{ quantity: 2 }] },
          ]);
          return cb(mockTx);
        },
      );

      await expect(
        service.createOrder('user-2', {
          items: [{ ticketTypeId: 'tt-b', quantity: 1 }],
          nik: TEST_NIK,
        }),
      ).rejects.toThrow(/Batas pembelian tercapai/);

      expect(mockTx.order.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            identity: { nikHmac: computeNikHmac(TEST_NIK) },
            OR: [
              { paymentStatus: 'PAID' },
              { paymentStatus: 'PENDING', expiresAt: { gt: expect.any(Date) } },
            ],
          }),
        }),
      );
      expect(mockTx.ticketType.updateMany).not.toHaveBeenCalled();
    });

    it('should allow exact remaining allowance (e.g., 2 existing + 2 requested = 4)', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(mockUser);
      mockPrisma.order.findUnique.mockResolvedValue(null);

      const createdOrder = {
        id: 'order-4',
        orderNumber: 'ORD-20261023-FOUR',
        userId: 'user-2',
        totalAmount: new Prisma.Decimal(500000),
        paymentStatus: 'PENDING',
        paymentUrl: null,
        idempotencyKey: null,
        requestFingerprint: null,
        orderItems: [
          {
            ticketTypeId: 'tt-b',
            quantity: 2,
            price: new Prisma.Decimal(250000),
            ticketType: mockTicketTypeB,
          },
        ],
      };

      mockPrisma.$transaction.mockImplementation(
        async (cb: (tx: typeof mockTx) => Promise<unknown>) => {
          mockTx.ticketType.findUnique.mockResolvedValueOnce(mockTicketTypeB);
          mockTx.order.findMany.mockResolvedValueOnce([
            { id: 'ord-paid', orderItems: [{ quantity: 2 }] },
          ]);
          mockTx.ticketType.updateMany.mockResolvedValue({ count: 1 });
          mockTx.order.create.mockResolvedValue(createdOrder);
          return cb(mockTx);
        },
      );

      mockPayments.createPaymentSession.mockResolvedValue({
        paymentSessionId: 'ps-4',
        paymentUrl: 'https://pay.xendit.co/four',
      });
      mockPrisma.order.update.mockResolvedValue({
        ...createdOrder,
        paymentUrl: 'https://pay.xendit.co/four',
      });

      const res = await service.createOrder('user-2', {
        items: [{ ticketTypeId: 'tt-b', quantity: 2 }],
        nik: TEST_NIK,
      });

      expect(res.paymentUrl).toBe('https://pay.xendit.co/four');
      expect(mockTx.ticketType.updateMany).toHaveBeenCalledTimes(1);
    });
  });

  describe('createOrder - idempotency', () => {
    it('should return existing order on idempotent retry with same fingerprint', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(mockUser);

      const existingOrder = {
        id: 'order-existing',
        orderNumber: 'ORD-20261023-EXIST',
        userId: 'user-1',
        paymentStatus: 'PENDING',
        paymentUrl: 'https://pay.xendit.co/existing',
        requestFingerprint: expect.any(String),
        idempotencyKey: 'idem-key-1',
        orderItems: [],
      };

      const dto = {
        items: [{ ticketTypeId: 'tt-a', quantity: 2 }],
        nik: TEST_NIK,
        idempotencyKey: 'idem-key-1',
      };

      const fingerprint = (service as any).computeFingerprint(dto);
      existingOrder.requestFingerprint = fingerprint;

      mockPrisma.order.findUnique.mockResolvedValue(existingOrder);

      const result = await service.createOrder('user-1', dto);

      expect(result.message).toBe('Order created successfully');
      expect(result.paymentUrl).toBe('https://pay.xendit.co/existing');
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('should reject idempotency key reuse with different NIK', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(mockUser);

      const originalDto = {
        items: [{ ticketTypeId: 'tt-a', quantity: 2 }],
        nik: TEST_NIK,
        idempotencyKey: 'idem-key-1',
      };

      const existingOrder = {
        id: 'order-existing',
        orderNumber: 'ORD-20261023-EXIST',
        userId: 'user-1',
        paymentStatus: 'PENDING',
        paymentUrl: 'https://pay.xendit.co/existing',
        requestFingerprint: (service as any).computeFingerprint(originalDto),
        idempotencyKey: 'idem-key-1',
        orderItems: [],
      };

      mockPrisma.order.findUnique.mockResolvedValue(existingOrder);

      await expect(
        service.createOrder('user-1', {
          items: [{ ticketTypeId: 'tt-a', quantity: 2 }],
          nik: TEST_NIK_ALT,
          idempotencyKey: 'idem-key-1',
        }),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('createOrder - Xendit failure', () => {
    it('should cancel order and restore quota on Xendit failure', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(mockUser);
      mockPrisma.order.findUnique.mockResolvedValue(null);

      const createdOrder = {
        id: 'order-fail',
        orderNumber: 'ORD-20261023-FAIL',
        userId: 'user-1',
        totalAmount: new Prisma.Decimal(100000),
        paymentStatus: 'PENDING',
        paymentUrl: null,
        idempotencyKey: null,
        requestFingerprint: null,
        orderItems: [
          {
            id: 'oi-1',
            ticketTypeId: 'tt-a',
            quantity: 2,
            price: new Prisma.Decimal(100000),
            ticketType: mockTicketTypeA,
          },
        ],
      };

      const cancelTx = {
        order: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        orderItem: {
          findMany: jest.fn().mockResolvedValue(createdOrder.orderItems),
        },
        ticketType: { update: jest.fn().mockResolvedValue({}) },
      };

      mockPrisma.$transaction
        .mockImplementationOnce(
          async (cb: (tx: typeof mockTx) => Promise<unknown>) => {
            mockTx.ticketType.findUnique.mockResolvedValueOnce(mockTicketTypeA);
            mockTx.ticketType.updateMany.mockResolvedValue({ count: 1 });
            mockTx.order.create.mockResolvedValue(createdOrder);
            return cb(mockTx);
          },
        )
        .mockImplementationOnce(
          async (cb: (tx: typeof cancelTx) => Promise<unknown>) => {
            return cb(cancelTx);
          },
        );

      mockPayments.createPaymentSession.mockRejectedValue(
        new Error('Xendit down'),
      );

      await expect(
        service.createOrder('user-1', {
          items: [{ ticketTypeId: 'tt-a', quantity: 2 }],
          nik: TEST_NIK,
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('createOrder - user not found', () => {
    it('should throw NotFoundException if user does not exist', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(null);

      await expect(
        service.createOrder('user-missing', {
          items: [{ ticketTypeId: 'tt-a', quantity: 1 }],
          nik: TEST_NIK,
        }),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('expireOrder and automatic expiration', () => {
    it('should transition PENDING expired order to EXPIRED and restore quota', async () => {
      const orderId = 'order-expired-1';
      const mockOrderItems = [
        {
          id: 'oi-1',
          orderId,
          ticketTypeId: 'tt-a',
          quantity: 3,
        },
        {
          id: 'oi-2',
          orderId,
          ticketTypeId: 'tt-b',
          quantity: 2,
        },
      ];

      const expireTx = {
        order: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        orderItem: {
          findMany: jest.fn().mockResolvedValue(mockOrderItems),
        },
        ticketType: {
          update: jest.fn().mockResolvedValue({}),
        },
      };

      mockPrisma.$transaction.mockImplementationOnce(
        async (cb: (tx: typeof expireTx) => Promise<unknown>) => cb(expireTx),
      );

      const result = await service.expireOrder(orderId);

      expect(result).toBe(true);
      expect(expireTx.order.updateMany).toHaveBeenCalledWith({
        where: {
          id: orderId,
          paymentStatus: 'PENDING',
          expiresAt: { lt: expect.any(Date) },
        },
        data: {
          paymentStatus: 'EXPIRED',
        },
      });

      expect(expireTx.ticketType.update).toHaveBeenCalledTimes(2);
      expect(expireTx.ticketType.update).toHaveBeenCalledWith({
        where: { id: 'tt-a' },
        data: { availableQuota: { increment: 3 } },
      });
      expect(expireTx.ticketType.update).toHaveBeenCalledWith({
        where: { id: 'tt-b' },
        data: { availableQuota: { increment: 2 } },
      });
    });

    it('should not restore quota if order is already PAID (race condition protection)', async () => {
      const orderId = 'order-paid-race';

      const expireTx = {
        order: {
          updateMany: jest.fn().mockResolvedValue({ count: 0 }), // order was already marked PAID or updated
        },
        orderItem: {
          findMany: jest.fn(),
        },
        ticketType: {
          update: jest.fn(),
        },
      };

      mockPrisma.$transaction.mockImplementationOnce(
        async (cb: (tx: typeof expireTx) => Promise<unknown>) => cb(expireTx),
      );

      const result = await service.expireOrder(orderId);

      expect(result).toBe(false);
      expect(expireTx.orderItem.findMany).not.toHaveBeenCalled();
      expect(expireTx.ticketType.update).not.toHaveBeenCalled();
    });

    it('should not restore quota a second time if already EXPIRED (idempotency)', async () => {
      const orderId = 'order-already-expired';

      const expireTx = {
        order: {
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
        orderItem: {
          findMany: jest.fn(),
        },
        ticketType: {
          update: jest.fn(),
        },
      };

      mockPrisma.$transaction.mockImplementationOnce(
        async (cb: (tx: typeof expireTx) => Promise<unknown>) => cb(expireTx),
      );

      const result = await service.expireOrder(orderId);

      expect(result).toBe(false);
      expect(expireTx.ticketType.update).not.toHaveBeenCalled();
    });

    it('should find expired pending orders and expire each in expirePendingOrders', async () => {
      mockPrisma.order.findMany.mockResolvedValueOnce([
        { id: 'exp-1' },
        { id: 'exp-2' },
      ]);

      const expireOrderSpy = jest
        .spyOn(service, 'expireOrder')
        .mockResolvedValue(true);

      const count = await service.expirePendingOrders('user-1');

      expect(count).toBe(2);
      expect(mockPrisma.order.findMany).toHaveBeenCalledWith({
        where: {
          paymentStatus: 'PENDING',
          expiresAt: { lt: expect.any(Date) },
          userId: 'user-1',
        },
        select: {
          id: true,
        },
      });
      expect(expireOrderSpy).toHaveBeenCalledWith('exp-1');
      expect(expireOrderSpy).toHaveBeenCalledWith('exp-2');

      expireOrderSpy.mockRestore();
    });

    it('should automatically trigger expiration check when getOrders is called', async () => {
      const expirePendingSpy = jest
        .spyOn(service, 'expirePendingOrders')
        .mockResolvedValue(1);

      mockPrisma.order.findMany.mockResolvedValueOnce([]);

      await service.getOrders('user-1');

      expect(expirePendingSpy).toHaveBeenCalledWith('user-1');
      expect(mockPrisma.order.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: 'user-1' },
        }),
      );

      expirePendingSpy.mockRestore();
    });
  });
});

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import { PaymentsService } from '../payments/payments.service';
import { PrismaService } from '../prisma/prisma.service';
import { CreateOrderDto } from './dto/create-order.dto';
import { QueryAdminOrdersDto } from './dto/query-admin-orders.dto';
import {
  computeNikHmac,
  encryptNik,
  isValidNik,
  normalizeNik,
} from './nik-crypto.util';
import { buildPaginatedResponse } from '../shared/helpers/paginate';
import { Prisma } from '../../generated/prisma/client';

const MAX_TICKETS_PER_NIK_PER_EVENT = 4;

@Injectable()
export class OrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly paymentsService: PaymentsService,
  ) {}

  async createOrder(userId: string, dto: CreateOrderDto) {
    const user = await this.prisma.user.findUnique({
      where: {
        id: userId,
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const normalizedNik = normalizeNik(dto.nik ?? '');
    if (!isValidNik(normalizedNik)) {
      throw new BadRequestException(
        'NIK must contain exactly 16 numeric digits',
      );
    }

    const nikHmac = computeNikHmac(normalizedNik);
    const nikEncrypted = encryptNik(normalizedNik);
    const fingerprint = this.computeFingerprint(dto, nikHmac);

    if (dto.idempotencyKey) {
      const existing = await this.prisma.order.findUnique({
        where: {
          userId_idempotencyKey: {
            userId,
            idempotencyKey: dto.idempotencyKey,
          },
        },
        include: {
          orderItems: {
            include: {
              ticketType: {
                include: {
                  event: true,
                },
              },
            },
          },
        },
      });

      if (existing) {
        if (existing.requestFingerprint !== fingerprint) {
          throw new ConflictException(
            'Idempotency key already used with a different request',
          );
        }

        if (existing.paymentUrl) {
          return {
            message: 'Order created successfully',
            order: existing,
            paymentUrl: existing.paymentUrl,
          };
        }

        if (
          existing.paymentStatus === 'FAILED' ||
          existing.paymentStatus === 'EXPIRED'
        ) {
          throw new ConflictException(
            'Previous order with this idempotency key has failed or expired. Use a new idempotency key.',
          );
        }

        return {
          message: 'Order created successfully',
          order: existing,
          paymentUrl: existing.paymentUrl,
        };
      }
    }

    const ticketTypeIds = dto.items.map((item) => item.ticketTypeId);
    const uniqueIds = [...new Set(ticketTypeIds)];
    if (uniqueIds.length !== ticketTypeIds.length) {
      throw new BadRequestException(
        'Duplicate ticket types in order items are not allowed',
      );
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + 15 * 60 * 1000);
    const orderNumber = this.generateOrderNumber(now);

    const order = await this.prisma.$transaction(async (tx) => {
      const ticketTypes = await Promise.all(
        dto.items.map((item) =>
          tx.ticketType.findUnique({
            where: { id: item.ticketTypeId },
            include: { event: true },
          }),
        ),
      );

      let eventId: string | null = null;

      for (let i = 0; i < dto.items.length; i++) {
        const ticketType = ticketTypes[i];
        const item = dto.items[i];

        if (!ticketType) {
          throw new NotFoundException(
            `Ticket type not found: ${item.ticketTypeId}`,
          );
        }

        if (eventId === null) {
          eventId = ticketType.eventId;
        } else if (ticketType.eventId !== eventId) {
          throw new BadRequestException(
            'All ticket types must belong to the same event',
          );
        }

        if (ticketType.event.status !== 'PUBLISHED') {
          throw new ConflictException(
            'Event is not available for ticket sales',
          );
        }

        if (ticketType.event.endDatetime <= now) {
          throw new ConflictException('Event has already ended');
        }
      }

      const resolvedEventId = eventId!;
      const requestedQuantity = dto.items.reduce(
        (sum, item) => sum + item.quantity,
        0,
      );

      // Serialize concurrent checkouts for the same NIK + event to prevent limit bypass
      if (typeof tx.$executeRaw === 'function') {
        const lockKey = `${resolvedEventId}:${nikHmac}`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
      }

      const existingOrders = await tx.order.findMany({
        where: {
          identity: {
            nikHmac,
          },
          OR: [
            { paymentStatus: 'PAID' },
            { paymentStatus: 'PENDING', expiresAt: { gt: now } },
          ],
          orderItems: {
            some: {
              ticketType: {
                eventId: resolvedEventId,
              },
            },
          },
        },
        select: {
          id: true,
          orderItems: {
            where: {
              ticketType: {
                eventId: resolvedEventId,
              },
            },
            select: {
              quantity: true,
            },
          },
        },
      });

      const existingTicketCount = existingOrders.reduce(
        (total, existingOrder) =>
          total +
          existingOrder.orderItems.reduce(
            (itemSum, orderItem) => itemSum + orderItem.quantity,
            0,
          ),
        0,
      );

      if (
        existingTicketCount + requestedQuantity >
        MAX_TICKETS_PER_NIK_PER_EVENT
      ) {
        const remaining = Math.max(
          0,
          MAX_TICKETS_PER_NIK_PER_EVENT - existingTicketCount,
        );
        throw new ConflictException(
          remaining === 0
            ? `Batas pembelian tercapai: NIK ini sudah memiliki ${existingTicketCount} dari maksimal ${MAX_TICKETS_PER_NIK_PER_EVENT} tiket untuk event ini.`
            : `Melebihi batas pembelian: maksimal ${MAX_TICKETS_PER_NIK_PER_EVENT} tiket per NIK per event. NIK ini sudah memiliki ${existingTicketCount} tiket (sisa kuota pembelian: ${remaining} tiket).`,
        );
      }

      for (let i = 0; i < dto.items.length; i++) {
        const ticketType = ticketTypes[i]!;
        const item = dto.items[i];

        const reservedQuota = await tx.ticketType.updateMany({
          where: {
            id: ticketType.id,
            availableQuota: {
              gte: item.quantity,
            },
          },
          data: {
            availableQuota: {
              decrement: item.quantity,
            },
          },
        });

        if (reservedQuota.count === 0) {
          throw new ConflictException(
            `Insufficient ticket quota for: ${ticketType.name}`,
          );
        }
      }

      let totalAmount = new Prisma.Decimal(0);
      const orderItemsData = dto.items.map((item, i) => {
        const ticketType = ticketTypes[i]!;
        const lineTotal = ticketType.price.mul(item.quantity);
        totalAmount = totalAmount.add(lineTotal);
        return {
          ticketTypeId: ticketType.id,
          quantity: item.quantity,
          price: ticketType.price,
        };
      });

      return tx.order.create({
        data: {
          orderNumber,
          userId,
          totalAmount,
          paymentStatus: 'PENDING',
          expiresAt,
          idempotencyKey: dto.idempotencyKey ?? null,
          requestFingerprint: dto.idempotencyKey ? fingerprint : null,
          identity: {
            create: {
              nikEncrypted,
              nikHmac,
            },
          },
          orderItems: {
            create: orderItemsData,
          },
        },
        include: {
          orderItems: {
            include: {
              ticketType: {
                include: {
                  event: true,
                },
              },
            },
          },
        },
      });
    });

    let paymentSession: {
      paymentSessionId: string;
      paymentUrl: string;
    };

    try {
      paymentSession = await this.paymentsService.createPaymentSession(
        order,
        user,
      );
    } catch {
      await this.cancelFailedPaymentOrder(order.id);
      throw new BadRequestException('Failed to create payment session');
    }

    try {
      const updatedOrder = await this.prisma.order.update({
        where: {
          id: order.id,
        },
        data: {
          pgTransactionId: paymentSession.paymentSessionId,
          paymentUrl: paymentSession.paymentUrl,
          paymentMethod: 'XENDIT_PAYMENT_SESSION',
        },
        include: {
          orderItems: {
            include: {
              ticketType: {
                include: {
                  event: true,
                },
              },
            },
          },
        },
      });

      return {
        message: 'Order created successfully',
        order: updatedOrder,
        paymentUrl: paymentSession.paymentUrl,
      };
    } catch {
      throw new BadRequestException('Failed to save payment session');
    }
  }

  async expireOrder(orderId: string): Promise<boolean> {
    return await this.prisma.$transaction(async (tx) => {
      const updatedOrder = await tx.order.updateMany({
        where: {
          id: orderId,
          paymentStatus: 'PENDING',
          expiresAt: { lt: new Date() },
        },
        data: {
          paymentStatus: 'EXPIRED',
        },
      });

      if (updatedOrder.count === 0) {
        return false;
      }

      const orderItems = await tx.orderItem.findMany({
        where: {
          orderId,
        },
      });

      for (const orderItem of orderItems) {
        await tx.ticketType.update({
          where: {
            id: orderItem.ticketTypeId,
          },
          data: {
            availableQuota: {
              increment: orderItem.quantity,
            },
          },
        });
      }

      return true;
    });
  }

  async expirePendingOrders(userId?: string): Promise<number> {
    const expiredOrders = await this.prisma.order.findMany({
      where: {
        paymentStatus: 'PENDING',
        expiresAt: { lt: new Date() },
        ...(userId && { userId }),
      },
      select: {
        id: true,
      },
    });

    let count = 0;
    for (const order of expiredOrders) {
      const expired = await this.expireOrder(order.id);
      if (expired) {
        count++;
      }
    }

    return count;
  }

  async getOrders(userId: string) {
    await this.expirePendingOrders(userId);

    return this.prisma.order.findMany({
      where: {
        userId,
      },
      include: {
        orderItems: {
          include: {
            ticketType: {
              include: {
                event: true,
              },
            },
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });
  }

  async getOrderDetail(userId: string, orderId: string) {
    let order = await this.prisma.order.findUnique({
      where: {
        id: orderId,
      },
      include: {
        orderItems: {
          include: {
            ticketType: {
              include: {
                event: true,
              },
            },
          },
        },
      },
    });

    if (!order) {
      throw new NotFoundException('Order not found');
    }

    if (order.userId !== userId) {
      throw new ForbiddenException('You do not have access to this order');
    }

    if (order.paymentStatus === 'PENDING' && order.expiresAt < new Date()) {
      await this.expireOrder(order.id);
      const refreshed = await this.prisma.order.findUnique({
        where: { id: orderId },
        include: {
          orderItems: {
            include: {
              ticketType: {
                include: {
                  event: true,
                },
              },
            },
          },
        },
      });
      if (refreshed) {
        order = refreshed;
      }
    }

    return order;
  }

  async getAdminOrders(query?: QueryAdminOrdersDto) {
    await this.expirePendingOrders();

    const page = query?.page || 1;
    const limit = query?.limit || 10;
    const skip = (page - 1) * limit;

    const where: Prisma.OrderWhereInput = {};

    if (query?.status) {
      where.paymentStatus = query.status;
    }

    if (query?.search) {
      where.OR = [
        { orderNumber: { contains: query.search, mode: 'insensitive' } },
        { user: { fullName: { contains: query.search, mode: 'insensitive' } } },
        { user: { email: { contains: query.search, mode: 'insensitive' } } },
      ];
    }

    if (query?.dateFrom || query?.dateTo) {
      where.createdAt = {};
      if (query.dateFrom) {
        where.createdAt.gte = new Date(query.dateFrom);
      }
      if (query.dateTo) {
        where.createdAt.lte = new Date(query.dateTo);
      }
    }

    const [orders, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              email: true,
            },
          },
          orderItems: {
            include: {
              ticketType: {
                include: {
                  event: {
                    select: {
                      id: true,
                      title: true,
                    },
                  },
                },
              },
            },
          },
        },
        orderBy: {
          createdAt: 'desc',
        },
        skip,
        take: limit,
      }),
      this.prisma.order.count({ where }),
    ]);

    return buildPaginatedResponse(orders, total, page, limit);
  }

  async getAdminOrderDetail(orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        user: {
          select: {
            id: true,
            fullName: true,
            email: true,
          },
        },
        orderItems: {
          include: {
            ticketType: {
              include: {
                event: {
                  select: {
                    id: true,
                    title: true,
                    location: true,
                    startDatetime: true,
                    endDatetime: true,
                  },
                },
              },
            },
            issuedTickets: {
              select: {
                id: true,
                ticketCode: true,
                isRedeemed: true,
                isCancelled: true,
                redeemedAt: true,
                createdAt: true,
              },
            },
          },
        },
      },
    });

    if (!order) {
      throw new NotFoundException('Order not found');
    }

    if (order.paymentStatus === 'PENDING' && order.expiresAt < new Date()) {
      await this.expireOrder(order.id);
      const refreshed = await this.prisma.order.findUnique({
        where: { id: orderId },
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              email: true,
            },
          },
          orderItems: {
            include: {
              ticketType: {
                include: {
                  event: {
                    select: {
                      id: true,
                      title: true,
                      location: true,
                      startDatetime: true,
                      endDatetime: true,
                    },
                  },
                },
              },
              issuedTickets: {
                select: {
                  id: true,
                  ticketCode: true,
                  isRedeemed: true,
                  isCancelled: true,
                  redeemedAt: true,
                  createdAt: true,
                },
              },
            },
          },
        },
      });
      if (refreshed) {
        return refreshed;
      }
    }

    return order;
  }

  private async cancelFailedPaymentOrder(orderId: string) {
    await this.prisma.$transaction(async (tx) => {
      const updatedOrder = await tx.order.updateMany({
        where: {
          id: orderId,
          paymentStatus: 'PENDING',
        },
        data: {
          paymentStatus: 'FAILED',
        },
      });

      if (updatedOrder.count === 0) {
        return;
      }

      const orderItems = await tx.orderItem.findMany({
        where: {
          orderId,
        },
      });

      for (const orderItem of orderItems) {
        await tx.ticketType.update({
          where: {
            id: orderItem.ticketTypeId,
          },
          data: {
            availableQuota: {
              increment: orderItem.quantity,
            },
          },
        });
      }
    });
  }

  private generateOrderNumber(date: Date) {
    const datePart = date.toISOString().slice(0, 10).replace(/-/g, '');
    const randomPart = randomBytes(4).toString('hex').toUpperCase();

    return `ORD-${datePart}-${randomPart}`;
  }

  private computeFingerprint(dto: CreateOrderDto, nikHmac?: string): string {
    const normalized = dto.items
      .map((item) => `${item.ticketTypeId}:${item.quantity}`)
      .sort()
      .join('|');
    const resolvedNikHmac =
      nikHmac ?? computeNikHmac(normalizeNik(dto.nik ?? ''));
    return createHash('sha256')
      .update(`${normalized}|${resolvedNikHmac}`)
      .digest('hex');
  }
}

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { TicketRedemptionDto } from './dto/ticket-redemption.dto';
import { Role } from '../../generated/prisma/client';

@Injectable()
export class TicketRedemptionService {
  constructor(private readonly prisma: PrismaService) {}

  async lookupTicket(
    userId: string,
    dto: TicketRedemptionDto,
    userRole?: Role,
  ) {
    const ticketCode = dto.ticketCode.trim().toUpperCase();

    const ticket = await this.prisma.issuedTicket.findUnique({
      where: { ticketCode },
      include: {
        orderItem: {
          include: {
            ticketType: {
              include: {
                event: {
                  include: {
                    staffs: {
                      where: { userId },
                    },
                  },
                },
              },
            },
            order: {
              select: {
                orderNumber: true,
                paymentStatus: true,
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
        },
      },
    });

    if (!ticket) {
      throw new NotFoundException('Ticket not found');
    }

    if (ticket.orderItem.order.paymentStatus !== 'PAID') {
      throw new NotFoundException('Ticket not found');
    }

    const staffAssignment = ticket.orderItem.ticketType.event.staffs;

    if (userRole !== Role.ADMIN && staffAssignment.length === 0) {
      throw new ForbiddenException('You are not assigned to this event');
    }

    const event = ticket.orderItem.ticketType.event;

    return {
      id: ticket.id,
      ticketCode: ticket.ticketCode,
      isRedeemed: ticket.isRedeemed,
      isCancelled: ticket.isCancelled,
      isRefunded: ticket.isRefunded,
      redeemedAt: ticket.redeemedAt,
      createdAt: ticket.createdAt,
      ticketType: {
        id: ticket.orderItem.ticketType.id,
        name: ticket.orderItem.ticketType.name,
        price: ticket.orderItem.ticketType.price,
      },
      event: {
        id: event.id,
        title: event.title,
        status: event.status,
        location: event.location,
        startDatetime: event.startDatetime,
        endDatetime: event.endDatetime,
      },
      order: {
        orderNumber: ticket.orderItem.order.orderNumber,
        paymentStatus: ticket.orderItem.order.paymentStatus,
      },
      owner: ticket.orderItem.order.user,
    };
  }

  async redeemTicket(userId: string, dto: TicketRedemptionDto) {
    const ticketCode = dto.ticketCode.trim().toUpperCase();

    return this.prisma.$transaction(async (tx) => {
      const ticket = await tx.issuedTicket.findUnique({
        where: { ticketCode },
        include: {
          orderItem: {
            include: {
              ticketType: {
                include: {
                  event: true,
                },
              },
              order: {
                select: {
                  orderNumber: true,
                  paymentStatus: true,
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
          },
        },
      });

      if (!ticket) {
        throw new NotFoundException('Ticket not found');
      }

      if (ticket.orderItem.order.paymentStatus !== 'PAID') {
        throw new NotFoundException('Ticket not found');
      }

      const event = ticket.orderItem.ticketType.event;

      const staffAssignment = await tx.eventStaff.findUnique({
        where: {
          eventId_userId: {
            eventId: event.id,
            userId,
          },
        },
      });

      if (!staffAssignment) {
        throw new ForbiddenException('You are not assigned to this event');
      }

      if (event.status !== 'PUBLISHED') {
        throw new BadRequestException(
          'Redemption is only allowed for published events',
        );
      }

      const now = new Date();
      if (now < event.startDatetime || now > event.endDatetime) {
        throw new BadRequestException(
          'Redemption is only allowed during the event schedule',
        );
      }

      if (ticket.isCancelled) {
        throw new ConflictException('Ticket has been cancelled');
      }

      if (ticket.isRefunded) {
        throw new ConflictException('Ticket has been refunded');
      }

      if (ticket.isRedeemed) {
        throw new ConflictException('Ticket has already been redeemed');
      }

      const redeemed = await tx.issuedTicket.updateMany({
        where: {
          id: ticket.id,
          isRedeemed: false,
          isCancelled: false,
          isRefunded: false,
        },
        data: {
          isRedeemed: true,
          redeemedAt: now,
        },
      });

      if (redeemed.count === 0) {
        throw new ConflictException('Ticket has already been redeemed');
      }

      return {
        message: 'Ticket redeemed successfully',
        ticket: {
          id: ticket.id,
          ticketCode: ticket.ticketCode,
          isRedeemed: true,
          redeemedAt: now,
          ticketType: {
            id: ticket.orderItem.ticketType.id,
            name: ticket.orderItem.ticketType.name,
            price: ticket.orderItem.ticketType.price,
          },
          event: {
            id: event.id,
            title: event.title,
            status: event.status,
            location: event.location,
            startDatetime: event.startDatetime,
            endDatetime: event.endDatetime,
          },
          order: {
            orderNumber: ticket.orderItem.order.orderNumber,
            paymentStatus: ticket.orderItem.order.paymentStatus,
          },
          owner: ticket.orderItem.order.user,
        },
      };
    });
  }
}

import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { SupportService } from './support.service';
import { CreateSupportTicketDto } from './dto/create-support-ticket.dto';
import { SendSupportMessageDto } from './dto/send-support-message.dto';
import { QuerySupportTicketsDto } from './dto/query-support-tickets.dto';

type AuthenticatedRequest = Request & {
  user: {
    userId: string;
  };
};

@UseGuards(JwtAuthGuard)
@Controller('support')
export class SupportController {
  constructor(private readonly supportService: SupportService) {}

  @Post('tickets')
  createTicket(
    @Req() req: AuthenticatedRequest,
    @Body() dto: CreateSupportTicketDto,
  ) {
    return this.supportService.createTicket(req.user.userId, dto);
  }

  // Static routes MUST precede :id to avoid route collisions
  @Get('tickets/my')
  getMyTickets(
    @Req() req: AuthenticatedRequest,
    @Query() query: QuerySupportTicketsDto,
  ) {
    return this.supportService.getMyTickets(req.user.userId, query);
  }

  @Get('tickets/unread-count')
  getMyUnreadCount(@Req() req: AuthenticatedRequest) {
    return this.supportService.getMyUnreadCount(req.user.userId);
  }

  @Patch('tickets/alert/dismiss')
  dismissMySupportAlert(@Req() req: AuthenticatedRequest) {
    return this.supportService.dismissMySupportAlert(req.user.userId);
  }

  @Get('tickets/:id')
  getMyTicketDetail(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) ticketId: string,
  ) {
    return this.supportService.getMyTicketDetail(req.user.userId, ticketId);
  }

  @Post('tickets/:id/messages')
  sendUserMessage(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) ticketId: string,
    @Body() dto: SendSupportMessageDto,
  ) {
    return this.supportService.sendUserMessage(req.user.userId, ticketId, dto);
  }

  @Patch('tickets/:id/read')
  markUserMessagesRead(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) ticketId: string,
  ) {
    return this.supportService.markUserMessagesRead(req.user.userId, ticketId);
  }
}

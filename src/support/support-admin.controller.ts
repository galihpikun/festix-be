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
import { RoleGuard } from '../auth/guards/role.guard';
import { Roles } from '../auth/decorators/role.decorator';
import { SupportService } from './support.service';
import { QuerySupportTicketsDto } from './dto/query-support-tickets.dto';
import { SendSupportMessageDto } from './dto/send-support-message.dto';
import { FlagSupportUserDto } from './dto/flag-support-user.dto';

type AuthenticatedRequest = Request & {
  user: {
    userId: string;
  };
};

@UseGuards(JwtAuthGuard, RoleGuard)
@Roles('ADMIN')
@Controller('support/admin')
export class SupportAdminController {
  constructor(private readonly supportService: SupportService) {}

  @Get('stats')
  getAdminStats() {
    return this.supportService.getAdminStats();
  }

  @Get('tickets')
  getAdminTickets(@Query() query: QuerySupportTicketsDto) {
    return this.supportService.getAdminTickets(query);
  }

  @Get('tickets/:id')
  getAdminTicketDetail(@Param('id', ParseUUIDPipe) ticketId: string) {
    return this.supportService.getAdminTicketDetail(ticketId);
  }

  @Post('tickets/:id/messages')
  replyAdminTicket(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) ticketId: string,
    @Body() dto: SendSupportMessageDto,
  ) {
    return this.supportService.replyAdminTicket(req.user.userId, ticketId, dto);
  }

  @Patch('tickets/:id/read')
  markAdminTicketRead(@Param('id', ParseUUIDPipe) ticketId: string) {
    return this.supportService.markAdminTicketRead(ticketId);
  }

  @Patch('tickets/:id/resolve')
  resolveTicket(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) ticketId: string,
  ) {
    return this.supportService.resolveTicket(req.user.userId, ticketId);
  }

  @Patch('tickets/:id/spam')
  moveTicketToSpam(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) ticketId: string,
  ) {
    return this.supportService.moveTicketToSpam(req.user.userId, ticketId);
  }

  @Patch('tickets/:id/trash')
  trashTicket(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) ticketId: string,
  ) {
    return this.supportService.trashTicket(req.user.userId, ticketId);
  }

  @Patch('tickets/:id/restore')
  restoreTicket(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) ticketId: string,
  ) {
    return this.supportService.restoreTicket(req.user.userId, ticketId);
  }

  @Patch('tickets/:id/dismiss-spam')
  dismissPotentialSpam(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) ticketId: string,
  ) {
    return this.supportService.dismissPotentialSpam(req.user.userId, ticketId);
  }

  @Patch('users/:userId/flag')
  setUserSupportFlag(
    @Req() req: AuthenticatedRequest,
    @Param('userId', ParseUUIDPipe) targetUserId: string,
    @Body() dto: FlagSupportUserDto,
  ) {
    return this.supportService.setUserSupportFlag(
      req.user.userId,
      targetUserId,
      dto,
    );
  }
}

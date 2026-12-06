import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RefundsService } from './refunds.service';
import { QueryOrganizerRefundsDto } from './dto/query-organizer-refunds.dto';

type AuthenticatedRequest = Request & {
  user: {
    userId: string;
  };
};

@Controller('refunds/organizer')
@UseGuards(JwtAuthGuard)
export class RefundsOrganizerController {
  constructor(private readonly refundsService: RefundsService) {}

  // Static 'stats' route MUST precede ':id'
  @Get('stats')
  getOrganizerRefundStats(
    @Req() req: AuthenticatedRequest,
    @Query('eventId', new ParseUUIDPipe({ optional: true })) eventId?: string,
  ) {
    return this.refundsService.getOrganizerRefundStats(
      req.user.userId,
      eventId,
    );
  }

  @Get()
  getOrganizerRefunds(
    @Req() req: AuthenticatedRequest,
    @Query() query: QueryOrganizerRefundsDto,
  ) {
    return this.refundsService.getOrganizerRefunds(req.user.userId, query);
  }

  @Get(':id')
  getOrganizerRefundDetail(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) refundId: string,
  ) {
    return this.refundsService.getOrganizerRefundDetail(
      req.user.userId,
      refundId,
    );
  }
}

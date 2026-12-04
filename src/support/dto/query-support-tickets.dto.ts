import { IsEnum, IsOptional } from 'class-validator';
import { SupportTicketStatus } from '../../../generated/prisma/client';
import { PaginationDto } from '../../shared/dto/pagination.dto';

export class QuerySupportTicketsDto extends PaginationDto {
  @IsOptional()
  @IsEnum(SupportTicketStatus)
  status?: SupportTicketStatus;
}

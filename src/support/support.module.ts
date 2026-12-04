import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { AuditLogsModule } from '../audit-logs/audit-logs.module';
import { SupportAdminController } from './support-admin.controller';
import { SupportController } from './support.controller';
import { SupportService } from './support.service';

@Module({
  imports: [PrismaModule, AuditLogsModule],
  controllers: [SupportAdminController, SupportController],
  providers: [SupportService],
  exports: [SupportService],
})
export class SupportModule {}

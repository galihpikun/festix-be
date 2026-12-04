import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './auth/auth.module';
import { MailModule } from './mail/mail.module';
import { CategoriesModule } from './categories/categories.module';
import { OrganizerModule } from './organizer/organizer.module';
import { CloudinaryModule } from './cloudinary/cloudinary.module';
import { EventsModule } from './events/events.module';
import { TicketTypesModule } from './ticket-types/ticket-types.module';
import { PaymentsModule } from './payments/payments.module';
import { OrdersModule } from './orders/orders.module';
import { IssuedTicketsModule } from './issued-tickets/issued-tickets.module';
import { TicketRedemptionModule } from './ticket-redemption/ticket-redemption.module';
import { AdminDashboardModule } from './admin-dashboard/admin-dashboard.module';
import { AuditLogsModule } from './audit-logs/audit-logs.module';
import { UsersModule } from './users/users.module';
import { StaffModule } from './staff/staff.module';
import { RefundsModule } from './refunds/refunds.module';
import { SupportModule } from './support/support.module';

@Module({
  imports: [
    PrismaModule,
    AuthModule,
    MailModule,
    CategoriesModule,
    OrganizerModule,
    CloudinaryModule,
    EventsModule,
    TicketTypesModule,
    PaymentsModule,
    OrdersModule,
    IssuedTicketsModule,
    TicketRedemptionModule,
    AdminDashboardModule,
    AuditLogsModule,
    UsersModule,
    StaffModule,
    RefundsModule,
    SupportModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}

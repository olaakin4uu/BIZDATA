import { Module } from '@nestjs/common';
import { TaxNetService } from './tax-net.service';
import { TaxNetController } from './tax-net.controller';
import { TaxNetHandoverService } from './tax-net-handover.service';
import { TaxAppModule } from '../tax-app/tax-app.module';

@Module({
  imports: [TaxAppModule],
  controllers: [TaxNetController],
  providers: [TaxNetService, TaxNetHandoverService],
})
export class TaxNetModule {}

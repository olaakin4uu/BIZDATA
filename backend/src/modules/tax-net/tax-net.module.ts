import { Module } from '@nestjs/common';
import { TaxNetService } from './tax-net.service';
import { TaxNetController } from './tax-net.controller';
import { TaxAppModule } from '../tax-app/tax-app.module';

@Module({
  imports: [TaxAppModule],
  controllers: [TaxNetController],
  providers: [TaxNetService],
})
export class TaxNetModule {}

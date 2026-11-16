import { Module } from '@nestjs/common';
import { TaxAppClient } from './tax-app.client';

/** Outbound link to the State Tax Administration System (lookup + registration). */
@Module({
  providers: [TaxAppClient],
  exports: [TaxAppClient],
})
export class TaxAppModule {}

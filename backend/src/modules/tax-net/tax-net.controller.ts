import { BadRequestException, Body, Controller, Get, Param, Post, Query, Res, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import type { Response } from 'express';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiTags, ApiOperation, ApiConsumes } from '@nestjs/swagger';
import { TaxNetService, type NetStatus } from './tax-net.service';
import { TaxNetHandoverService, type HandoverKind } from './tax-net-handover.service';
import { TaxSystemSyncService } from './tax-system-sync.service';
import { StaffAuthGuard } from '../../common/guards/staff-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentStaff } from '../../common/decorators/current-staff.decorator';

@ApiTags('Tax Net')
@ApiBearerAuth()
@UseGuards(StaffAuthGuard, RolesGuard)
@Controller('tax-net')
export class TaxNetController {
  constructor(private service: TaxNetService, private handover: TaxNetHandoverService, private sync: TaxSystemSyncService) {}

  @Get('report')
  @ApiOperation({ summary: 'Tax-net comparative — Captured / Unverified / Invisible, ranked by observed inflow' })
  report(@Query() q: any) {
    return this.service.report({
      status: q.status as NetStatus | undefined,
      type: q.type,
      year: q.year ? parseInt(q.year, 10) : undefined,
      page: q.page ? parseInt(q.page, 10) : undefined,
      limit: q.limit ? parseInt(q.limit, 10) : undefined,
      payeGap: q.payeGap === 'true' || q.payeGap === '1',
    });
  }

  @Post('kirs-confirm/start')
  @Roles('SUPER_ADMIN', 'ADMIN')
  @ApiOperation({ summary: 'Read the State Tax System registry and record, per taxpayer, whether it confirms the TIN (reads only; changes nothing)' })
  startKirsConfirm(@CurrentStaff() u: any) {
    return this.sync.start(u.id);
  }

  @Get('kirs-confirm/status')
  @Roles('SUPER_ADMIN', 'ADMIN', 'SUPERVISOR', 'ANALYST')
  @ApiOperation({ summary: 'Progress of the latest confirmation run, and what the findings add up to' })
  kirsConfirmStatus() {
    return this.sync.status();
  }

  @Get('tax-system/status')
  @Roles('SUPER_ADMIN', 'ADMIN', 'SUPERVISOR')
  @ApiOperation({ summary: 'Check the link to the State Tax System (read-only: health and record counts)' })
  taxSystemStatus(@CurrentStaff() u: any) {
    return this.service.taxSystemStatus(u.id);
  }

  @Get('kirs-lgas')
  @Roles('SUPER_ADMIN', 'ADMIN', 'SUPERVISOR', 'ANALYST')
  @ApiOperation({ summary: 'The Kano LGAs as the State Tax System numbers them (learned from its registry)' })
  kirsLgas() {
    return this.sync.listLgas();
  }

  @Get('register-preview/:id')
  @Roles('SUPER_ADMIN', 'ADMIN', 'SUPERVISOR', 'ANALYST')
  @ApiOperation({ summary: 'What the Register form needs: the kind of request, what is known, and what the tax system still requires' })
  registerPreview(@Param('id') id: string) {
    return this.service.registerPreview(id);
  }

  @Post('register/:id')
  @Roles('SUPER_ADMIN', 'ADMIN', 'SUPERVISOR', 'ANALYST')
  @ApiOperation({ summary: 'Manually register one taxpayer into the net (assign/confirm a TIN), or ask the tax system to register them' })
  register(@Param('id') id: string, @Body() body: { tin?: string; extra?: unknown }, @CurrentStaff() u: any) {
    return this.service.register(id, u.id, { tin: body?.tin, extra: body?.extra });
  }

  @Post('auto-register')
  @Roles('SUPER_ADMIN', 'ADMIN', 'SUPERVISOR')
  @ApiOperation({ summary: 'Auto/bulk register registerable taxpayers (optionally scoped or inflow-gated)' })
  autoRegister(
    @Body() body: { ids?: string[]; minInflow?: number; limit?: number },
    @CurrentStaff() u: any,
  ) {
    return this.service.autoRegister(u.id, {
      ids: body?.ids,
      minInflow: body?.minInflow,
      limit: body?.limit,
    });
  }

  // ── Hand the unregistered list to the State Tax System ─────────────────────
  private kindOf(v: unknown): HandoverKind {
    return v === 'pit' || v === 'paye' ? v : 'all';
  }

  @Get('handover/summary')
  @Roles('SUPER_ADMIN', 'ADMIN', 'SUPERVISOR', 'ANALYST')
  @ApiOperation({ summary: 'How many taxpayers are waiting to be registered by the tax system' })
  handoverSummary() {
    return this.handover.summary();
  }

  @Get('handover/export')
  @Roles('SUPER_ADMIN', 'ADMIN', 'SUPERVISOR')
  @ApiOperation({ summary: 'Watermarked Excel of unregistered taxpayers for the tax system to register' })
  async handoverExport(@Query() q: any, @CurrentStaff() u: any, @Res() res: Response) {
    const r = await this.handover.export(u, { kind: this.kindOf(q.kind), limit: q.limit ? parseInt(q.limit, 10) : undefined });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${r.fileName}"`);
    res.setHeader('X-Rows-Pit', String(r.pit));
    res.setHeader('X-Rows-Paye', String(r.paye));
    res.send(r.buffer);
  }

  @Post('handover/import')
  @Roles('SUPER_ADMIN', 'ADMIN')
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Load the TINs / PAYE numbers the tax system issued (the returned file). ?dryRun=true to preview' })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 50 * 1024 * 1024 } }))
  importReturned(@UploadedFile() file: any, @Query('dryRun') dryRun: string, @CurrentStaff() u: any) {
    if (!file) throw new BadRequestException('file is required');
    return this.handover.importReturned(u.id, file, { dryRun: dryRun === 'true' || dryRun === '1' });
  }

  @Post('handover/push')
  @Roles('SUPER_ADMIN', 'ADMIN', 'SUPERVISOR')
  @ApiOperation({ summary: 'Send the unregistered list to the State Tax System (look up first, register only those not found)' })
  push(@Body() body: { kind?: string; limit?: number }, @CurrentStaff() u: any) {
    return this.handover.push(u.id, { kind: this.kindOf(body?.kind), limit: body?.limit });
  }
}

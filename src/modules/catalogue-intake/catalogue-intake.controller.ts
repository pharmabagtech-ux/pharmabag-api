import {
  Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post,
  Query, Req, Res, UploadedFile, UseGuards, UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import type { Response } from 'express';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CatalogueIntakeService } from './catalogue-intake.service';

/**
 * Admin-only staging tool. Nothing here writes to the live catalogue: the end
 * product is a CSV of approved rows that is uploaded through the existing
 * "Upload New" screen.
 */
@ApiTags('Catalogue Intake')
@ApiBearerAuth('JWT-auth')
@Controller('catalogue-intake')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
export class CatalogueIntakeController {
  constructor(private readonly service: CatalogueIntakeService) {}

  @Get('description-coverage')
  descriptionCoverage() {
    return this.service.descriptionCoverage();
  }

  @Post('batches/from-catalogue')
  @HttpCode(HttpStatus.CREATED)
  fromCatalogue(@Body() body: { name?: string; limit?: number }, @Req() req: any) {
    return this.service.createDescriptionBatch(body?.name, Number(body?.limit) || undefined, req.user?.id ?? req.user?.sub);
  }

  @Get('status')
  status() {
    return this.service.aiStatus();
  }

  @Get('batches')
  list() {
    return this.service.listBatches();
  }

  @Post('batches')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 100 * 1024 * 1024 } }))
  create(@UploadedFile() file: any, @Body('name') name: string | undefined, @Body('generate') generate: string | undefined, @Body('defaultCategory') defaultCategory: string | undefined, @Body('checkDuplicates') checkDuplicates: string | undefined, @Req() req: any) {
    return this.service.createBatch(file, name, req.user?.id ?? req.user?.sub, generate, defaultCategory, checkDuplicates !== '0');
  }

  @Get('batches/:id')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.getBatch(id);
  }

  @Get('batches/:id/rows')
  rows(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('filter') filter = 'all',
    @Query('q') q?: string,
    @Query('page') page = '1',
    @Query('limit') limit = '50',
  ) {
    return this.service.listRows(id, filter as any, q, parseInt(page, 10) || 1, parseInt(limit, 10) || 50);
  }

  @Patch('rows/:rowId')
  updateRow(@Param('rowId', ParseUUIDPipe) rowId: string, @Body() body: Record<string, any>) {
    return this.service.updateRow(rowId, body ?? {});
  }

  @Post('batches/:id/approve-clean')
  @HttpCode(HttpStatus.OK)
  approveClean(@Param('id', ParseUUIDPipe) id: string, @Query('includeAiWritten') includeAiWritten?: string) {
    return this.service.approveAllClean(id, includeAiWritten === '1');
  }

  @Post('batches/:id/assign-skus')
  @HttpCode(HttpStatus.OK)
  assignSkus(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.assignSkus(id);
  }

  @Post('batches/:id/retry-failed')
  @HttpCode(HttpStatus.OK)
  retry(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.retryFailed(id);
  }

  @Post('batches/:id/pause')
  @HttpCode(HttpStatus.OK)
  pause(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.setRunning(id, false);
  }

  @Post('batches/:id/resume')
  @HttpCode(HttpStatus.OK)
  resume(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.setRunning(id, true);
  }

  @Post('batches/:id/recheck-duplicates')
  @HttpCode(HttpStatus.OK)
  recheck(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.recheckDuplicates(id);
  }

  @Delete('batches/:id')
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.deleteBatch(id);
  }

  @Get('batches/:id/export')
  async export(@Param('id', ParseUUIDPipe) id: string, @Res() res: Response) {
    const csv = await this.service.exportApproved(id);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename=catalogue-intake-approved.csv');
    res.status(HttpStatus.OK).send(csv);
  }
}

import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiConsumes,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { IdParamDto } from '../common/dto/id-param.dto';
import { ErrorResponseDto } from '../common/dto/error-response.dto';
import { AdminOnly } from '../common/guards/admin-auth.guard';
import { R2AdsService } from '../storage/r2-ads.service';
import { AdsService } from './ads.service';
import { AdListResponseDto, AdminAdDetailsResponseDto, DeletedAdEnvelopeDto } from './dto/ad.response.dto';
import { CreateAdDto } from './dto/create-ad.dto';
import { ListAdsQueryDto } from './dto/list-ads.query.dto';
import { UpdateAdDto } from './dto/update-ad.dto';

const CACHE_NOTE = 'The public GET /api/v1/ads reflects the change immediately (the Redis cache is invalidated).';

/** Multer in-memory file shape (avoids a hard dependency on @types/multer at build time). */
type UploadedImageFile = {
  buffer: Buffer;
  mimetype: string;
  originalname: string;
  size: number;
};

@ApiTags('Admin ads')
@AdminOnly()
@Controller({ path: 'admin/ads', version: '1' })
export class AdminAdsController {
  constructor(
    private readonly ads: AdsService,
    private readonly r2Ads: R2AdsService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'List ads, including inactive, scheduled and expired ones' })
  @ApiOkResponse({ type: AdListResponseDto })
  @ApiBadRequestResponse({ type: ErrorResponseDto })
  async list(@Query() query: ListAdsQueryDto) {
    const result = await this.ads.list(query);
    return { data: result.items, meta: result.meta };
  }

  @Post('upload-image')
  @ApiOperation({
    summary: 'Upload an ad image to the R2 ads bucket',
    description: 'Returns a public imageUrl to store on the ad. Requires R2_* env. Max 5 MB; JPEG/PNG/WebP/GIF.',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: { file: { type: 'string', format: 'binary' } },
      required: ['file'],
    },
  })
  @ApiOkResponse({ description: '{ imageUrl, key }' })
  @ApiBadRequestResponse({ type: ErrorResponseDto })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024, files: 1 } }))
  async uploadImage(@UploadedFile() file?: UploadedImageFile) {
    if (!file) throw new BadRequestException('file is required');
    return this.r2Ads.uploadAdImage(file);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get an ad' })
  @ApiOkResponse({ type: AdminAdDetailsResponseDto })
  @ApiNotFoundResponse({ type: ErrorResponseDto })
  getById(@Param() params: IdParamDto) {
    return this.ads.getById(params.id);
  }

  @Post()
  @ApiOperation({ summary: 'Create an ad', description: CACHE_NOTE })
  @ApiOkResponse({ type: AdminAdDetailsResponseDto })
  @ApiBadRequestResponse({ type: ErrorResponseDto, description: 'Invalid fields or endAt before startAt (VALIDATION_ERROR).' })
  create(@Body() dto: CreateAdDto) {
    return this.ads.create(dto);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update an ad (partial)', description: CACHE_NOTE })
  @ApiOkResponse({ type: AdminAdDetailsResponseDto })
  @ApiBadRequestResponse({ type: ErrorResponseDto })
  @ApiNotFoundResponse({ type: ErrorResponseDto })
  update(@Param() params: IdParamDto, @Body() dto: UpdateAdDto) {
    return this.ads.update(params.id, dto);
  }

  @Patch('groups/:groupId/activate')
  @ApiOperation({ summary: 'Activate every ad in a multi-placement group', description: CACHE_NOTE })
  @ApiOkResponse({ description: '{ groupId, updated }' })
  @ApiNotFoundResponse({ type: ErrorResponseDto })
  activateGroup(@Param('groupId') groupId: string) {
    return this.ads.setGroupActive(groupId, true);
  }

  @Patch('groups/:groupId/deactivate')
  @ApiOperation({ summary: 'Deactivate every ad in a multi-placement group', description: CACHE_NOTE })
  @ApiOkResponse({ description: '{ groupId, updated }' })
  @ApiNotFoundResponse({ type: ErrorResponseDto })
  deactivateGroup(@Param('groupId') groupId: string) {
    return this.ads.setGroupActive(groupId, false);
  }

  @Delete('groups/:groupId')
  @ApiOperation({ summary: 'Delete every ad in a multi-placement group', description: CACHE_NOTE })
  @ApiOkResponse({ description: '{ groupId, deleted }' })
  @ApiNotFoundResponse({ type: ErrorResponseDto })
  removeGroup(@Param('groupId') groupId: string) {
    return this.ads.removeGroup(groupId);
  }

  @Patch(':id/activate')
  @ApiOperation({ summary: 'Activate an ad', description: `Sets isActive=true. It is served while inside startAt/endAt. ${CACHE_NOTE}` })
  @ApiOkResponse({ type: AdminAdDetailsResponseDto })
  @ApiNotFoundResponse({ type: ErrorResponseDto })
  activate(@Param() params: IdParamDto) {
    return this.ads.setActive(params.id, true);
  }

  @Patch(':id/deactivate')
  @ApiOperation({ summary: 'Deactivate an ad', description: `Sets isActive=false. ${CACHE_NOTE}` })
  @ApiOkResponse({ type: AdminAdDetailsResponseDto })
  @ApiNotFoundResponse({ type: ErrorResponseDto })
  deactivate(@Param() params: IdParamDto) {
    return this.ads.setActive(params.id, false);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete an ad permanently', description: `Prefer deactivate to keep history. ${CACHE_NOTE}` })
  @ApiOkResponse({ type: DeletedAdEnvelopeDto })
  @ApiNotFoundResponse({ type: ErrorResponseDto })
  remove(@Param() params: IdParamDto) {
    return this.ads.remove(params.id);
  }
}

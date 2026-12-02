import { Injectable, BadRequestException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  CopyObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Storage } from '@google-cloud/storage';
import { randomUUID } from 'crypto';

/**
 * Slug-sanitises a catalogue image base name: lowercase, alphanumerics and
 * single hyphens only. Shared by upload and rename so a hand-typed name and
 * an auto-derived one land in the same shape.
 */
export function sanitizeImageBaseName(name: string): string {
  return (name || '')
    .toLowerCase()
    .replace(/\.[a-z0-9]{2,5}$/i, '') // tolerate a pasted extension
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
}

/**
 * Key prefixes that hold private documents. These are only ever handed out
 * as short-lived presigned links, never as public URLs.
 */
export const PRIVATE_PREFIXES = [
  'kyc-documents/',
  'drug-licenses/',
  'payment-proofs/',
];

/**
 * Object storage: AWS S3, any S3-compatible endpoint, or Google Cloud Storage.
 *
 * With no STORAGE_* variables set this behaves exactly as before: AWS S3,
 * bucket from AWS_BUCKET, public URLs of the form
 * https://<bucket>.s3.<region>.amazonaws.com/<key>.
 *
 * Google Cloud Storage, keyless (recommended on GCP; uses the server's own
 * attached service account, so there is no access key to store or leak):
 *   STORAGE_PROVIDER=gcs
 *   STORAGE_BUCKET=<public bucket>
 *   STORAGE_PRIVATE_BUCKET=<private bucket>             (optional)
 *   STORAGE_PUBLIC_BASE_URL=https://media.pharmabag.in  (no trailing slash)
 *
 * Any S3-compatible endpoint with HMAC keys:
 *   STORAGE_ENDPOINT=https://storage.googleapis.com
 *   STORAGE_ACCESS_KEY_ID / STORAGE_SECRET_ACCESS_KEY
 *   plus STORAGE_BUCKET / STORAGE_PRIVATE_BUCKET / STORAGE_PUBLIC_BASE_URL
 *
 * Old S3 URLs already stored in the database and indexed by search engines
 * are still understood (renames and presigning), so nothing has to be
 * rewritten for the code to work.
 */
@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
  private readonly s3: S3Client;
  /** Set only when STORAGE_PROVIDER=gcs. */
  private readonly gcs?: Storage;
  private readonly bucket: string;
  private readonly region: string;
  /** Bucket for PRIVATE_PREFIXES; same as `bucket` unless configured. */
  private readonly privateBucket?: string;
  /** Base for public URLs; defaults to the legacy S3 virtual-host URL. */
  private readonly publicBaseUrl?: string;

  constructor(private readonly config: ConfigService) {
    if (this.config.get<string>('STORAGE_PROVIDER') === 'gcs') {
      this.gcs = new Storage();
    }
    const endpoint = this.config.get<string>('STORAGE_ENDPOINT');
    this.region = endpoint
      ? this.config.get<string>('STORAGE_REGION', 'auto')
      : this.config.get<string>('AWS_REGION', 'ap-south-1');
    this.bucket =
      this.config.get<string>('STORAGE_BUCKET') ||
      this.config.get<string>('AWS_BUCKET', 'pharmabag03');
    this.privateBucket =
      this.config.get<string>('STORAGE_PRIVATE_BUCKET') || undefined;
    const base = this.config.get<string>('STORAGE_PUBLIC_BASE_URL');
    this.publicBaseUrl = base
      ? base.replace(/\/+$/, '')
      : this.gcs
        ? `https://storage.googleapis.com/${this.bucket}`
        : undefined;

    if (this.gcs) {
      this.s3 = new S3Client({ region: this.region });
      this.logger.log(
        `Object storage: Google Cloud Storage bucket=${this.bucket}` +
          (this.privateBucket ? ` private=${this.privateBucket}` : ''),
      );
    } else if (endpoint) {
      const accessKeyId = this.config.get<string>('STORAGE_ACCESS_KEY_ID');
      const secretAccessKey = this.config.get<string>(
        'STORAGE_SECRET_ACCESS_KEY',
      );
      this.s3 = new S3Client({
        region: this.region,
        endpoint,
        forcePathStyle: true,
        credentials:
          accessKeyId && secretAccessKey
            ? { accessKeyId, secretAccessKey }
            : undefined,
        // GCS's S3-compatible API rejects the CRC checksum headers newer
        // AWS SDKs add by default; only send them when an operation needs it.
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
      });
      this.logger.log(
        `Object storage: ${endpoint} bucket=${this.bucket}` +
          (this.privateBucket ? ` private=${this.privateBucket}` : ''),
      );
    } else {
      this.s3 = new S3Client({
        region: this.region,
      });
    }
  }

  /** Public URL for a key in the public bucket. */
  private publicUrl(key: string): string {
    const base =
      this.publicBaseUrl ??
      `https://${this.bucket}.s3.${this.region}.amazonaws.com`;
    return `${base}/${key}`;
  }

  /** Write an object to the given bucket. */
  private async putObject(
    bucket: string,
    key: string,
    body: Buffer,
    contentType: string,
  ): Promise<void> {
    if (this.gcs) {
      await this.gcs
        .bucket(bucket)
        .file(key)
        .save(body, { contentType, resumable: false });
      return;
    }
    await this.s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
  }

  /** Server-side copy within one bucket. */
  private async copyObject(
    bucket: string,
    fromKey: string,
    toKey: string,
  ): Promise<void> {
    if (this.gcs) {
      const b = this.gcs.bucket(bucket);
      await b.file(fromKey).copy(b.file(toKey));
      return;
    }
    await this.s3.send(
      new CopyObjectCommand({
        Bucket: bucket,
        CopySource: `${bucket}/${encodeURIComponent(fromKey).replace(/%2F/g, '/')}`,
        Key: toKey,
      }),
    );
  }

  /** Short-lived read link for a (private) object. */
  private async signedGetUrl(
    bucket: string,
    key: string,
    expiresIn: number,
  ): Promise<string> {
    if (this.gcs) {
      const [url] = await this.gcs
        .bucket(bucket)
        .file(key)
        .getSignedUrl({
          version: 'v4',
          action: 'read',
          expires: Date.now() + expiresIn * 1000,
        });
      return url;
    }
    return getSignedUrl(
      this.s3,
      new GetObjectCommand({ Bucket: bucket, Key: key }),
      { expiresIn },
    );
  }

  /** Which bucket a key lives in. */
  private bucketFor(key: string): string {
    if (this.privateBucket && PRIVATE_PREFIXES.some((p) => key.startsWith(p))) {
      return this.privateBucket;
    }
    return this.bucket;
  }

  /**
   * Extract the object key from a stored URL. Understands the configured
   * public base URL, legacy S3 virtual-host URLs and GCS path-style URLs.
   * Returns null when the value is not a URL this service issued.
   */
  keyFromUrl(url: string): string | null {
    // Keys are returned exactly as they appear in the URL (no decoding),
    // matching how the service has always treated them.
    const clean = url.split('?')[0].split('#')[0];
    if (this.publicBaseUrl && clean.startsWith(`${this.publicBaseUrl}/`)) {
      return clean.slice(this.publicBaseUrl.length + 1);
    }
    const s3Marker = '.amazonaws.com/';
    const s3Idx = clean.indexOf(s3Marker);
    if (s3Idx !== -1) {
      return clean.slice(s3Idx + s3Marker.length);
    }
    const gcsPrefix = 'https://storage.googleapis.com/';
    if (clean.startsWith(gcsPrefix)) {
      const rest = clean.slice(gcsPrefix.length);
      const slash = rest.indexOf('/');
      if (slash !== -1) return rest.slice(slash + 1);
    }
    return null;
  }

  private readonly ALLOWED_IMAGE_TYPES = [
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/jpg',
    // The catalogue's existing 109 product images are AVIF; uploads that
    // replace them must be accepted in the same format.
    'image/avif',
  ];

  private readonly ALLOWED_DOC_TYPES = [
    'image/jpeg',
    'image/png',
    'image/webp',
    'application/pdf',
  ];

  private readonly MAX_FILE_SIZE = 5 * 1024 * 1024; // 5 MB

  async uploadProductImage(file: Express.Multer.File): Promise<string> {
    this.validateFile(file, this.ALLOWED_IMAGE_TYPES);
    const key = await this.upload(file, 'product-images');
    return this.publicUrl(key);
  }

  /**
   * Catalogue (master product) image with an SEO-meaningful file name.
   *
   * Unlike the uuid-named uploads above, the key here IS the SEO surface:
   * `images/<base-name>.<ext>`, where the caller derives base-name from the
   * product name (the storefront's convention appends "-pharmabag"). Goes to
   * the same `images/` folder as the existing catalogue set.
   */
  async uploadCatalogueImage(
    file: Express.Multer.File,
    baseName: string,
  ): Promise<string> {
    this.validateFile(file, this.ALLOWED_IMAGE_TYPES);
    const safe = sanitizeImageBaseName(baseName);
    if (!safe) throw new BadRequestException('Invalid image file name');
    const ext = (file.originalname.split('.').pop() || 'jpg').toLowerCase();
    const key = `images/${safe}.${ext.replace(/[^a-z0-9]/g, '') || 'jpg'}`;
    await this.putObject(this.bucket, key, file.buffer, file.mimetype);
    this.logger.log(`Catalogue image uploaded: ${key}`);
    return this.publicUrl(key);
  }

  /**
   * Rename a catalogue image by server-side S3 copy.
   *
   * The OLD object is deliberately left in place: its URL may still be cached
   * in rendered pages, sitemaps and Google's image index for hours, and a
   * dangling 404 there costs more than a few duplicated kilobytes.
   */
  async renameCatalogueImage(
    currentUrl: string,
    newBaseName: string,
  ): Promise<string> {
    const oldKey = this.keyFromUrl(currentUrl);
    if (!oldKey) throw new BadRequestException('Not a catalogue image URL');
    const safe = sanitizeImageBaseName(newBaseName);
    if (!safe) throw new BadRequestException('Invalid image file name');
    const ext = (oldKey.split('.').pop() || 'avif').toLowerCase();
    const newKey = `images/${safe}.${ext}`;
    if (newKey === oldKey) return currentUrl;
    await this.copyObject(this.bucket, oldKey, newKey);
    this.logger.log(`Catalogue image renamed (copied): ${oldKey} -> ${newKey}`);
    return this.publicUrl(newKey);
  }

  async uploadDrugLicense(file: Express.Multer.File): Promise<string> {
    this.validateFile(file, this.ALLOWED_DOC_TYPES);
    // For sensitive docs, return the Key, which will be used with /storage/view to get a presigned URL
    return this.upload(file, 'drug-licenses');
  }

  async uploadPaymentProof(file: Express.Multer.File): Promise<string> {
    this.validateFile(file, this.ALLOWED_DOC_TYPES);
    // For sensitive docs, return the Key
    return this.upload(file, 'payment-proofs');
  }

  async uploadKycDocument(file: Express.Multer.File): Promise<string> {
    this.validateFile(file, this.ALLOWED_DOC_TYPES);
    // For KYC, return the Key, not the public URL
    return this.upload(file, 'kyc-documents');
  }

  /**
   * Generate a temporary (presigned) URL for a private file
   * @param key S3 key (e.g. kyc-documents/uuid.pdf)
   * @param expiresIn Seconds until the link expires (default 1 hour)
   */
  async getPresignedUrl(
    key: string,
    expiresIn: number = 3600,
  ): Promise<string> {
    // Robust key extraction: If the 'key' is accidentally a full S3 URL, extract the actual key part
    let actualKey = key;
    if (key.startsWith('http')) {
      actualKey = this.keyFromUrl(key) ?? key;
    }

    return this.signedGetUrl(this.bucketFor(actualKey), actualKey, expiresIn);
  }

  async uploadBlogImage(file: Express.Multer.File): Promise<string> {
    this.validateFile(file, this.ALLOWED_IMAGE_TYPES);
    const key = await this.upload(file, 'blog-images');
    return this.publicUrl(key);
  }

  /**
   * Promo banner artwork. A public URL, like blog images — the storefront
   * renders these for logged-out visitors, so a signed URL would expire
   * mid-page and leave the strip broken.
   */
  async uploadBannerImage(file: Express.Multer.File): Promise<string> {
    this.validateFile(file, this.ALLOWED_IMAGE_TYPES);
    const key = await this.upload(file, 'banner-images');
    return this.publicUrl(key);
  }

  async uploadSettlementProof(file: Express.Multer.File): Promise<string> {
    this.validateFile(file, this.ALLOWED_DOC_TYPES);
    const key = await this.upload(file, 'settlement-proofs');
    return this.publicUrl(key);
  }

  private validateFile(
    file: Express.Multer.File,
    allowedTypes: string[],
  ): void {
    if (!file) {
      throw new BadRequestException('No file provided');
    }

    if (!allowedTypes.includes(file.mimetype)) {
      throw new BadRequestException(
        `Invalid file type: ${file.mimetype}. Allowed: ${allowedTypes.join(', ')}`,
      );
    }

    if (file.size > this.MAX_FILE_SIZE) {
      throw new BadRequestException(
        `File too large. Maximum size is ${this.MAX_FILE_SIZE / (1024 * 1024)}MB`,
      );
    }
  }

  private async upload(
    file: Express.Multer.File,
    folder: string,
  ): Promise<string> {
    const ext = file.originalname.split('.').pop() || 'bin';
    const key = `${folder}/${randomUUID()}.${ext}`;

    await this.putObject(this.bucketFor(key), key, file.buffer, file.mimetype);
    this.logger.log(`File uploaded to object storage: ${key}`);
    return key;
  }
}

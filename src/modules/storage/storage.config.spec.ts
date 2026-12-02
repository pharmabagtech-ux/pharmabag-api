import { ConfigService } from '@nestjs/config';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { StorageService } from './storage.service';

jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest.fn(() => Promise.resolve('https://signed.example/url')),
}));

type SentInput = { Bucket: string; Key: string; CopySource?: string };

/**
 * Storage must keep working unchanged on AWS until cutover, and work against
 * Google Cloud Storage (S3-compatible API) once the STORAGE_* variables are set,
 * without breaking any URL already saved in the database or indexed by Google.
 */
describe('StorageService configuration', () => {
  const make = (env: Record<string, string>) =>
    new StorageService(new ConfigService(env));

  const asFile = (originalname: string, mimetype: string) =>
    ({
      originalname,
      mimetype,
      size: 1024,
      buffer: Buffer.from('x'),
    }) as unknown as Express.Multer.File;
  const image = asFile('hero.png', 'image/png');
  const pdf = asFile('licence.pdf', 'application/pdf');

  /** Replace the S3 client with a recorder and return what it was sent. */
  const capture = (service: StorageService): SentInput[] => {
    const sent: SentInput[] = [];
    const fake = {
      send: (cmd: { input: SentInput }) => {
        sent.push(cmd.input);
        return Promise.resolve({});
      },
    };
    Object.assign(service, { s3: fake });
    return sent;
  };

  const lastPresignInput = () => {
    const calls = (getSignedUrl as jest.Mock).mock.calls as Array<
      [unknown, GetObjectCommand]
    >;
    return calls[calls.length - 1][1].input;
  };

  beforeEach(() => jest.clearAllMocks());

  describe('with no STORAGE_* variables (current AWS setup)', () => {
    const env = { AWS_REGION: 'ap-south-1', AWS_BUCKET: 'pharmabag03' };

    it('returns the same public S3 URLs as before', async () => {
      const service = make(env);
      const sent = capture(service);
      const url = await service.uploadBannerImage(image);
      expect(url).toMatch(
        /^https:\/\/pharmabag03\.s3\.ap-south-1\.amazonaws\.com\/banner-images\/[0-9a-f-]+\.png$/,
      );
      expect(sent[0].Bucket).toBe('pharmabag03');
    });

    it('keeps private documents in the same bucket', async () => {
      const service = make(env);
      const sent = capture(service);
      const key = await service.uploadKycDocument(pdf);
      expect(key).toMatch(/^kyc-documents\//);
      expect(sent[0].Bucket).toBe('pharmabag03');
    });
  });

  describe('with Google Cloud Storage configured', () => {
    const env = {
      AWS_BUCKET: 'pharmabag03',
      STORAGE_ENDPOINT: 'https://storage.googleapis.com',
      STORAGE_ACCESS_KEY_ID: 'test-id',
      STORAGE_SECRET_ACCESS_KEY: 'test-secret',
      STORAGE_BUCKET: 'pharmabag-public',
      STORAGE_PRIVATE_BUCKET: 'pharmabag-private',
      STORAGE_PUBLIC_BASE_URL: 'https://media.pharmabag.in/',
    };

    it('uploads public images to the public bucket and returns the new URL', async () => {
      const service = make(env);
      const sent = capture(service);
      const url = await service.uploadProductImage(image);
      expect(sent[0].Bucket).toBe('pharmabag-public');
      expect(url).toBe(`https://media.pharmabag.in/${sent[0].Key}`);
    });

    it('uploads KYC, drug licences and payment proofs to the private bucket', async () => {
      const service = make(env);
      const sent = capture(service);
      await service.uploadKycDocument(pdf);
      await service.uploadDrugLicense(pdf);
      await service.uploadPaymentProof(pdf);
      expect(sent.map((s) => s.Bucket)).toEqual([
        'pharmabag-private',
        'pharmabag-private',
        'pharmabag-private',
      ]);
    });

    it('presigns private keys against the private bucket', async () => {
      const service = make(env);
      await service.getPresignedUrl('drug-licenses/abc.pdf');
      expect(lastPresignInput()).toEqual({
        Bucket: 'pharmabag-private',
        Key: 'drug-licenses/abc.pdf',
      });
    });

    it('still presigns old S3 URLs saved in the database', async () => {
      const service = make(env);
      await service.getPresignedUrl(
        'https://pharmabag03.s3.ap-south-1.amazonaws.com/kyc-documents/k.pdf',
      );
      expect(lastPresignInput()).toEqual({
        Bucket: 'pharmabag-private',
        Key: 'kyc-documents/k.pdf',
      });
    });

    it('renames a catalogue image stored under an old S3 URL', async () => {
      const service = make(env);
      const sent = capture(service);
      const url = await service.renameCatalogueImage(
        'https://pharmabag03.s3.ap-south-1.amazonaws.com/images/old-name.avif',
        'New Name',
      );
      expect(sent[0]).toMatchObject({
        Bucket: 'pharmabag-public',
        CopySource: 'pharmabag-public/images/old-name.avif',
        Key: 'images/new-name.avif',
      });
      expect(url).toBe('https://media.pharmabag.in/images/new-name.avif');
    });
  });

  describe('with Google Cloud Storage, keyless (STORAGE_PROVIDER=gcs)', () => {
    const env = {
      AWS_BUCKET: 'pharmabag03',
      STORAGE_PROVIDER: 'gcs',
      STORAGE_BUCKET: 'pharmabag-public',
      STORAGE_PRIVATE_BUCKET: 'pharmabag-private',
      STORAGE_PUBLIC_BASE_URL: 'https://media.pharmabag.in',
    };

    type GcsCall = {
      op: 'save' | 'copy' | 'sign';
      bucket: string;
      key: string;
      to?: string;
      opts?: unknown;
    };
    /** Replace the GCS client with a recorder and return what it was asked. */
    const captureGcs = (service: StorageService): GcsCall[] => {
      const calls: GcsCall[] = [];
      const file = (bucket: string, key: string) => ({
        key,
        save: (_body: Buffer, opts: unknown) => {
          calls.push({ op: 'save', bucket, key, opts });
          return Promise.resolve();
        },
        copy: (dest: { key: string }) => {
          calls.push({ op: 'copy', bucket, key, to: dest.key });
          return Promise.resolve();
        },
        getSignedUrl: (opts: unknown) => {
          calls.push({ op: 'sign', bucket, key, opts });
          return Promise.resolve(['https://signed.gcs/url']);
        },
      });
      Object.assign(service, {
        gcs: { bucket: (b: string) => ({ file: (k: string) => file(b, k) }) },
      });
      return calls;
    };

    it('uploads public images to the public bucket and returns the media URL', async () => {
      const service = make(env);
      const calls = captureGcs(service);
      const url = await service.uploadProductImage(image);
      expect(calls[0]).toMatchObject({
        op: 'save',
        bucket: 'pharmabag-public',
        opts: { contentType: 'image/png', resumable: false },
      });
      expect(url).toBe(`https://media.pharmabag.in/${calls[0].key}`);
    });

    it('uploads KYC documents to the private bucket', async () => {
      const service = make(env);
      const calls = captureGcs(service);
      const key = await service.uploadKycDocument(pdf);
      expect(calls[0]).toMatchObject({
        op: 'save',
        bucket: 'pharmabag-private',
        key,
      });
    });

    it('signs a short-lived read link for a private document', async () => {
      const service = make(env);
      const calls = captureGcs(service);
      const url = await service.getPresignedUrl(
        'https://pharmabag03.s3.ap-south-1.amazonaws.com/drug-licenses/d.pdf',
        600,
      );
      expect(url).toBe('https://signed.gcs/url');
      expect(calls[0]).toMatchObject({
        op: 'sign',
        bucket: 'pharmabag-private',
        key: 'drug-licenses/d.pdf',
        opts: { version: 'v4', action: 'read' },
      });
    });

    it('renames a catalogue image stored under an old S3 URL', async () => {
      const service = make(env);
      const calls = captureGcs(service);
      const url = await service.renameCatalogueImage(
        'https://pharmabag03.s3.ap-south-1.amazonaws.com/images/old-name.avif',
        'New Name',
      );
      expect(calls[0]).toEqual({
        op: 'copy',
        bucket: 'pharmabag-public',
        key: 'images/old-name.avif',
        to: 'images/new-name.avif',
      });
      expect(url).toBe('https://media.pharmabag.in/images/new-name.avif');
    });

    it('defaults public URLs to storage.googleapis.com when no base URL is set', async () => {
      const service = make({ ...env, STORAGE_PUBLIC_BASE_URL: '' });
      const calls = captureGcs(service);
      const url = await service.uploadBlogImage(image);
      expect(url).toBe(
        `https://storage.googleapis.com/pharmabag-public/${calls[0].key}`,
      );
    });
  });

  describe('keyFromUrl', () => {
    const service = make({
      STORAGE_ENDPOINT: 'https://storage.googleapis.com',
      STORAGE_BUCKET: 'pharmabag-public',
      STORAGE_PUBLIC_BASE_URL: 'https://media.pharmabag.in',
    });

    it.each([
      ['https://media.pharmabag.in/images/a.avif', 'images/a.avif'],
      [
        'https://pharmabag03.s3.ap-south-1.amazonaws.com/blog-images/b.png',
        'blog-images/b.png',
      ],
      [
        'https://storage.googleapis.com/pharmabag-public/banner-images/c.png',
        'banner-images/c.png',
      ],
      ['https://media.pharmabag.in/images/a.avif?w=640#x', 'images/a.avif'],
    ])('%s -> %s', (url, key) => {
      expect(service.keyFromUrl(url)).toBe(key);
    });

    it('returns null for URLs it did not issue', () => {
      expect(
        service.keyFromUrl('https://images.unsplash.com/photo'),
      ).toBeNull();
    });
  });
});

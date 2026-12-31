import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface AiProductResult {
  /** Spelling-corrected, completed name. Equals the input when nothing needed fixing. */
  correctedName: string;
  /** false => the model was not sure. Every field below is then ignored. */
  confident: boolean;
  company: string | null;
  category1: string | null;
  category2: string | null;
  category3: string | null;
  composition: string | null;
  description: string | null;
}

/** The key was refused. Stops the whole batch: no row can succeed. */
export class AiAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AiAuthError';
  }
}

/** Worth retrying (rate limit, vendor 5xx, timeout, unreadable reply). */
export class AiTransientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AiTransientError';
  }
}

const SYSTEM_PROMPT = `You clean up pharmaceutical product names for an Indian online pharmacy catalogue.

You are given ONE product name exactly as a supplier typed it (it may be misspelled, abbreviated or incomplete). Reply with a single JSON object and nothing else:

{
  "correctedName": string,   // the name with spelling fixed and short forms (TAB, CAP, SYP, OINT) spelled out. Keep every number, strength and variant letter (e.g. "40", "H", "SR", "DS") exactly as given.
  "confident": boolean,      // true ONLY if you recognise this specific product
  "company": string,         // manufacturer / marketing company
  "category1": string,       // type: Ethical, Generic, Ayurvedic, Surgical, OTC, Nutraceutical, ...
  "category2": string,       // form: Tablet, Capsule, Syrup, Injection, Cream, Ointment, Drops, ...
  "category3": string,       // therapeutic class: Antibiotic, Antidiabetic, Vitamin, ...
  "composition": string,     // active ingredients WITH strengths, e.g. "Telmisartan 40mg"
  "description": string      // one or two sentences on what it is used for
}

Hard rules:
- NEVER guess. If you are not sure of the product, set "confident" to false and leave company, category1, category2, category3, composition and description as empty strings.
- NEVER invent or change a strength. If the strength or composition is not certain, leave "composition" empty.
- Do not merge or split products: "TELMA 40" and "TELMA 40 H" are different products.
- Output JSON only, no commentary.`;

@Injectable()
export class IntakeAiService {
  private readonly logger = new Logger(IntakeAiService.name);

  constructor(private readonly config: ConfigService) {}

  /** The key lives in the server's environment only; it is never sent to a browser. */
  private get apiKey(): string | undefined {
    return this.config.get<string>('ANTHROPIC_API_KEY') || undefined;
  }

  get model(): string {
    return this.config.get<string>('INTAKE_AI_MODEL') || 'claude-haiku-5-5';
  }

  isConfigured(): boolean {
    return !!this.apiKey;
  }

  async enrich(productName: string): Promise<AiProductResult> {
    const key = this.apiKey;
    if (!key) throw new AiAuthError('No Anthropic API key is configured on the server.');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);

    let res: Response;
    try {
      res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          'x-api-key': key,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: this.model,
          max_tokens: 600,
          temperature: 0,
          system: SYSTEM_PROMPT,
          messages: [{ role: 'user', content: productName }],
        }),
      });
    } catch (err: any) {
      throw new AiTransientError(`AI request failed: ${err?.name === 'AbortError' ? 'timed out' : err?.message}`);
    } finally {
      clearTimeout(timer);
    }

    if (res.status === 401 || res.status === 403) {
      throw new AiAuthError(
        'The Anthropic API key was refused (HTTP ' + res.status + '). Check the key on the server.',
      );
    }
    if (res.status === 429 || res.status >= 500) {
      throw new AiTransientError(`AI service busy (HTTP ${res.status}).`);
    }
    if (!res.ok) {
      const body = (await res.text().catch(() => '')).slice(0, 200);
      // A 400 usually means billing/credits or a bad model name: not row-specific.
      if (res.status === 400 && /credit|billing|model/i.test(body)) {
        throw new AiAuthError(`The AI request was rejected: ${body}`);
      }
      throw new Error(`AI request rejected (HTTP ${res.status}): ${body}`);
    }

    const payload: any = await res.json().catch(() => null);
    const text: string = (payload?.content ?? [])
      .filter((b: any) => b?.type === 'text')
      .map((b: any) => b.text)
      .join('');
    return this.parse(text, productName);
  }

  /** Exposed for tests. Anything unparseable is treated as "not sure". */
  parse(text: string, inputName: string): AiProductResult {
    const unsure: AiProductResult = {
      correctedName: inputName,
      confident: false,
      company: null,
      category1: null,
      category2: null,
      category3: null,
      composition: null,
      description: null,
    };
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) return unsure;

    let obj: any;
    try {
      obj = JSON.parse(text.slice(start, end + 1));
    } catch {
      return unsure;
    }

    const s = (v: unknown): string | null => {
      const t = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
      return t === '' ? null : t;
    };

    if (obj?.confident !== true) {
      return { ...unsure, correctedName: s(obj?.correctedName) ?? inputName };
    }
    return {
      correctedName: s(obj.correctedName) ?? inputName,
      confident: true,
      company: s(obj.company),
      category1: s(obj.category1),
      category2: s(obj.category2),
      category3: s(obj.category3),
      composition: s(obj.composition),
      description: s(obj.description),
    };
  }
}

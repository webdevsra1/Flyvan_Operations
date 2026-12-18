import { z } from 'zod';
import type { ParsedPhoto } from '../lib/validation';

export interface ExtractedRouteRow {
  route: string;
  wave: string;
  city: string;
  area: string;
  parcels: string;
  stops: string;
  duration: string;
  average: string;
  pickups: string;
}

const routeRowSchema = z.object({
  route: z.string().trim().min(1).max(80),
  wave: z.string().trim().max(30).optional().default(''),
  city: z.string().trim().max(60).optional().default(''),
  area: z.string().trim().max(60).optional().default(''),
  parcels: z.union([z.number(), z.string()]).transform((v) => {
    const clean = String(v).replace(/,/g, '').trim();
    return /^\d{1,5}$/.test(clean) ? clean : '';
  }),
  stops: z
    .union([z.number(), z.string(), z.null()])
    .optional()
    .transform((v) => {
      if (v === null || v === undefined) return '';
      const clean = String(v).replace(/,/g, '').trim();
      return /^\d{1,5}$/.test(clean) ? clean : '';
    }),
  duration: z.string().trim().max(40).optional().default(''),
  average: z.string().trim().max(40).optional().default(''),
  pickups: z
    .union([z.number(), z.string(), z.null()])
    .optional()
    .transform((v) => {
      if (v === null || v === undefined) return '';
      const clean = String(v).replace(/,/g, '').trim();
      return /^\d{1,5}$/.test(clean) ? clean : '';
    }),
});

const responseSchema = z.object({
  routes: z.array(routeRowSchema).max(40),
});

const VISION_JSON_SCHEMA = {
  type: 'object',
  properties: {
    routes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          route: { type: 'string' },
          wave: { type: 'string' },
          city: { type: 'string' },
          area: { type: 'string' },
          parcels: { type: 'string' },
          stops: { type: 'string' },
          duration: { type: 'string' },
          average: { type: 'string' },
          pickups: { type: 'string' },
        },
        required: ['route', 'wave', 'parcels', 'duration'],
        additionalProperties: false,
      },
    },
  },
  required: ['routes'],
  additionalProperties: false,
};

export async function extractRoutesWithVisionAI(
  ai: Ai,
  photo: ParsedPhoto,
): Promise<ExtractedRouteRow[]> {
  if (photo.format !== 'jpg' && photo.format !== 'png') {
    throw new Error('Route sheet OCR supports JPG or PNG screenshots.');
  }

  const mime = photo.format === 'jpg' ? 'image/jpeg' : 'image/png';
  const base64 = Buffer.from(photo.bytes).toString('base64');
  const dataUrl = `data:${mime};base64,${base64}`;

  const prompt = [
    'Read the delivery route dispatch table from this screenshot.',
    'Extract every route row in order (maximum 40 rows).',
    'Route codes usually look like OTTA1220 or PEMB2201 (4 uppercase letters followed by 4-6 digits).',
    'Return JSON with a "routes" array. Each item must have:',
    '- route: exact route code string',
    '- wave: wave label if shown (e.g. "Wave 1"), else ""',
    '- city: city name if shown, else ""',
    '- area: area code/label if shown, else ""',
    '- parcels: integer digits as string (e.g. "145"), else ""',
    '- stops: integer digits as string if shown, else ""',
    '- duration: estimated duration text (e.g. "6:30 hrs"), else ""',
    '- average: average metric if shown, else ""',
    '- pickups: integer digits as string if shown, else ""',
    'If a value is unreadable or missing, use "". Do not invent numbers.',
  ].join('\n');

  const result = await ai.run('@cf/meta/llama-4-scout-17b-16e-instruct', {
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: dataUrl } },
        ],
      },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'route_sheet_extraction',
        strict: true,
        schema: VISION_JSON_SCHEMA,
      },
    },
    max_tokens: 2048,
    temperature: 0,
  });

  const rawText =
    typeof result === 'object' && result !== null && 'response' in result
      ? (result as { response: unknown }).response
      : result;

  const parsedJson =
    typeof rawText === 'string'
      ? JSON.parse(rawText.replace(/^```json\s*|\s*```$/g, '').trim())
      : rawText;

  const validated = responseSchema.parse(parsedJson);
  return validated.routes.slice(0, 40);
}

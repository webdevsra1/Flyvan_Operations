import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';
import { cloudflareTest } from '@cloudflare/vitest-plugin';

const driverPdfB64 = readFileSync('output/Flyvan_Driver_Services_Agreement_2027.pdf').toString('base64');
const rentalPdfB64 = readFileSync('output/Flyvan_Vehicle_Rental_Agreement_2027_Draft.pdf').toString('base64');

export default defineConfig({
  define: {
    __TEST_DRIVER_PDF_B64__: JSON.stringify(driverPdfB64),
    __TEST_RENTAL_PDF_B64__: JSON.stringify(rentalPdfB64),
  },
  test: {
    deps: {
      optimizer: {
        ssr: {
          enabled: true,
          include: ['pdf-lib', '@pdf-lib/standard-fonts', 'pako'],
        },
      },
    },
  },
  plugins: [
    cloudflareTest({
      remoteBindings: false,
      wrangler: {
        configPath: './wrangler.jsonc',
      },
      miniflare: {
        bindings: {
          DATA_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
          BOOTSTRAP_SECRET: 'test-bootstrap-secret-2026',
          BILL_TO_ADDRESS: '1285 Lotus Street, Ottawa, ON',
        },
      },
    }),
  ],
});

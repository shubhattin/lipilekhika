import { type_at_once } from '../test_commons';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import z from 'zod';

/**
 * This context length test is the foundation of an efficient typing tool.
 * As it will decide when to clear the context array.
 *
 * Clearing context helps keeping the client side context windows as short as possible.
 */
const schema = z.object({
  index: z.number(),
  text: z.string(),
  context: z.number()
});

const data_folder = path.join(__dirname, '../../../../../test_data/typing/context');

describe('Context Clear (Typing Mode)', () => {
  for (const file of fs.readdirSync(data_folder)) {
    if (!file.endsWith('.yaml')) continue;
    describe(`${file.split('.')[0]}`, () => {
      const test_data = schema
        .array()
        .parse(YAML.parse(fs.readFileSync(path.join(data_folder, file), 'utf-8')));
      test_data.forEach((test_case) => {
        it(`${test_case.index} - "${test_case.text}"`, () => {
          const { context_length } = type_at_once(test_case.text, 'Devanagari');
          expect(context_length).toBe(test_case.context);
        });
      });
    });
  }
});

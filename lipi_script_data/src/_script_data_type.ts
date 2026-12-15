import { z } from 'zod';
import { SCRIPT_LIST } from './lang_list';

const ListKindSchema = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]);

const KramaTextEntrySchema = z.union([
  z.string(),
  z.tuple([z.string(), ListKindSchema]),
  z.tuple([z.string(), z.literal(4), z.number().int()])
]);

const KramaValueSchema = z.union([z.number().int(), z.array(z.number().int())]);

const TextToKramaMapEntrySchema = z.union([
  z.tuple([z.string()]),
  z.tuple([z.string(), KramaValueSchema.nullable()]),
  z.tuple([z.string(), KramaValueSchema.nullable(), z.string().nullable()]),
  z.tuple([
    z.string(),
    KramaValueSchema.nullable(),
    z.string().nullable(),
    ListKindSchema.nullable()
  ])
]);

export const TypingTextToKramaMapEntrySchema = z.union([
  z.tuple([z.string()]),
  z.tuple([z.string(), KramaValueSchema.nullable()]),
  z.tuple([z.string(), KramaValueSchema.nullable(), z.string().nullable()]),
  z.tuple([
    z.string(),
    KramaValueSchema.nullable(),
    z.string().nullable(),
    ListKindSchema.nullable()
  ]),
  z.tuple([
    z.string(),
    KramaValueSchema.nullable(),
    z.string().nullable(),
    ListKindSchema.nullable(),
    z.number().int().nullable()
  ])
]);

export const typingMapSchema = z.array(TypingTextToKramaMapEntrySchema);

const CustomScriptCharEntrySchema = z.union([
  z.tuple([z.string(), z.number().int().nullable()]),
  z.tuple([z.string(), z.number().int().nullable(), ListKindSchema])
]);

const CommonScriptDataSchema = z.object({
  script_name: z.enum(SCRIPT_LIST),
  script_id: z.number().int(),
  krama_text_arr: z.array(KramaTextEntrySchema),
  text_to_krama_map: z.array(TextToKramaMapEntrySchema),
  typing_map_ref: z.string().min(1).optional(),
  custom_script_chars_arr: z.array(CustomScriptCharEntrySchema)
});

const BrahmicScriptDataSchema = CommonScriptDataSchema.extend({
  script_type: z.literal('brahmic'),
  halant: z.string(),
  nuqta: z.string().nullable().optional(),
  schwa_property: z.boolean()
});

const OtherScriptDataSchema = CommonScriptDataSchema.extend({
  script_type: z.literal('other'),
  schwa_character: z.string()
});

export const scriptDataSchema = z.discriminatedUnion('script_type', [
  BrahmicScriptDataSchema,
  OtherScriptDataSchema
]);

export type ScriptData = z.infer<typeof scriptDataSchema>;

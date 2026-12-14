import type {
  OutputScriptData,
  TypingMapData
} from '@lipilekhika/script-data/output_script_data_schema';
import type { script_list_type } from '../../utils/lang_list';

export function fetchScriptDataPayload(script_name: script_list_type): Promise<OutputScriptData> {
  return import(`../../script_data/${script_name}.json`).then((m) => m.default as OutputScriptData);
}

export function fetchTypingMapPayload(typing_map_ref: string): Promise<TypingMapData> {
  return import(`../../script_data/typing_maps/${typing_map_ref}.json`).then(
    (m) => m.default as TypingMapData
  );
}

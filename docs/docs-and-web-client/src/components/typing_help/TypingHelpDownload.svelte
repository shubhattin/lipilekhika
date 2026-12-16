<!--
  Downloads the typing help as a printable chart (PNG or PDF). The defaults give the letters a
  learner needs on one page; "More options" has the colours, the paper and the sections.
-->
<script lang="ts">
  import * as Popover from '~/lib/components/ui/popover';
  import * as Accordion from '~/lib/components/ui/accordion';
  import { Checkbox } from '~/lib/components/ui/checkbox';
  import { Label } from '~/lib/components/ui/label';
  import { buttonVariants, Button } from '~/lib/components/ui/button';
  import { Download, Image as ImageIcon, FileText, LoaderCircle } from 'lucide-svelte';
  import { cn } from '~/lib/utils.js';
  import type { Layout } from './layout';
  import {
    DEFAULT_PARTS,
    PAPER,
    availableParts,
    chartFileName,
    pdfPageCount,
    type ChartFormat,
    type ChartTheme,
    type PaperSize
  } from './chart/chart_layout';

  let {
    layout_prom,
    mode,
    font,
    other_font,
    show_alternates,
    class: className = ''
  }: {
    layout_prom: Promise<Layout>;
    mode: 'typing' | 'compare';
    /** font classes of the script and of the compared script */
    font: string;
    other_font: string;
    /** the starting value of the alternates option, from the typing help */
    show_alternates: boolean;
    class?: string;
  } = $props();

  let open = $state(false);
  let format = $state<ChartFormat>('png');
  let theme = $state<ChartTheme>('color');
  let paper = $state<PaperSize>('a4');
  let parts = $state<string[]>([...DEFAULT_PARTS]);
  // svelte-ignore state_referenced_locally
  let alternates = $state(show_alternates);
  let busy = $state(false);
  let error = $state<string | null>(null);

  // the alternates option follows the checkbox of the typing help until the menu is opened
  $effect(() => {
    const value = show_alternates;
    if (!open) alternates = value;
  });

  let layout = $state<Layout | null>(null);
  $effect(() => {
    const prom = layout_prom;
    layout = null;
    prom
      .then((l) => {
        if (prom === layout_prom) layout = l;
      })
      .catch(() => {});
  });

  let available = $derived(layout ? availableParts(layout) : []);
  let chosen = $derived(available.filter((p) => parts.includes(p.id)));
  let pages = $derived(layout ? pdfPageCount(layout, { mode, alternates, paper, parts }) : 1);
  let is_default = $derived(
    theme === 'color' &&
      paper === 'a4' &&
      available.every((p) => parts.includes(p.id) === DEFAULT_PARTS.includes(p.id))
  );

  const togglePart = (id: string, on: boolean) => {
    parts = on ? [...parts, id] : parts.filter((p) => p !== id);
  };
  const reset = () => {
    theme = 'color';
    paper = 'a4';
    parts = [...DEFAULT_PARTS];
    alternates = show_alternates;
  };

  async function download() {
    if (!layout || busy) return;
    busy = true;
    error = null;
    try {
      // the drawing code is loaded only when a chart is downloaded
      const { renderChart, downloadBlob, fontFamilyOf } = await import('./chart/draw');
      const blob = await renderChart(layout, {
        format,
        theme,
        paper,
        parts,
        mode,
        alternates,
        font: fontFamilyOf(font),
        other_font: fontFamilyOf(other_font)
      });
      downloadBlob(blob, chartFileName(layout, format));
      open = false;
    } catch (err) {
      console.error(err);
      error = 'Could not make the chart. Please try again.';
    } finally {
      busy = false;
    }
  }
</script>

{#snippet segmented(
  label: string,
  value: string,
  options: { value: string; label: string; icon?: typeof ImageIcon }[],
  set: (v: string) => void,
  cls = ''
)}
  <div
    role="radiogroup"
    aria-label={label}
    class={cn('grid grid-cols-2 gap-0.5 rounded-md bg-muted p-0.5', cls)}
  >
    {#each options as option (option.value)}
      <button
        type="button"
        role="radio"
        aria-checked={value === option.value}
        onclick={() => set(option.value)}
        class={cn(
          'flex h-7 items-center justify-center gap-1.5 rounded px-2 text-xs font-medium transition-colors outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50',
          value === option.value
            ? 'bg-background text-foreground shadow-sm'
            : 'text-muted-foreground hover:text-foreground'
        )}
      >
        {#if option.icon}
          <option.icon class="size-3.5" />
        {/if}
        {option.label}
      </button>
    {/each}
  </div>
{/snippet}

{#snippet option_row(label: string)}
  <span class="w-14 shrink-0 text-xs text-muted-foreground">{label}</span>
{/snippet}

<Popover.Root bind:open>
  <Popover.Trigger
    class={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'h-8 shrink-0', className)}
    title="Download as an image or a PDF"
    aria-label="Download chart"
  >
    <Download />
    <!-- the compare row is full, there it is only the icon -->
    <span class={mode === 'typing' ? 'hidden sm:inline' : 'sr-only'}>Download</span>
  </Popover.Trigger>
  <Popover.Content
    align="end"
    collisionPadding={8}
    class="max-h-(--bits-popover-content-available-height) w-[min(17rem,calc(100vw-1rem))] overflow-y-auto p-0"
  >
    <div class="space-y-1.5 p-3">
      {@render segmented(
        'Format',
        format,
        [
          { value: 'png', label: 'Image', icon: ImageIcon },
          { value: 'pdf', label: 'PDF', icon: FileText }
        ],
        (v) => (format = v as ChartFormat)
      )}
      <p class="text-[11px] text-muted-foreground">
        {#if format === 'pdf'}
          {PAPER[paper].label}, {pages === 1 ? 'fits on one page' : `${pages} pages`}
        {:else}
          {pages === 1 ? 'PNG, one page' : 'PNG, one long image'}
        {/if}
        {#if chosen.length < available.length}
          · {chosen.length} of {available.length} sections
        {/if}
      </p>
    </div>

    <Accordion.Root type="single" class="border-t px-3">
      <Accordion.Item value="more">
        <Accordion.Trigger class="py-2 text-xs text-muted-foreground hover:text-foreground">
          More options
        </Accordion.Trigger>
        <Accordion.Content class="space-y-2 pb-2.5">
          <div class="flex items-center gap-2">
            {@render option_row('Colours')}
            {@render segmented(
              'Colours',
              theme,
              [
                { value: 'color', label: 'Colour' },
                { value: 'mono', label: 'B & W' }
              ],
              (v) => (theme = v as ChartTheme),
              'flex-1'
            )}
          </div>
          <div class="flex items-center gap-2">
            {@render option_row('Paper')}
            {@render segmented(
              'Paper',
              paper,
              [
                { value: 'a4', label: 'A4' },
                { value: 'letter', label: 'Letter' }
              ],
              (v) => (paper = v as PaperSize),
              'flex-1'
            )}
          </div>
          <div class="flex items-center gap-2 pt-0.5">
            <Checkbox id="chart-alternates" bind:checked={alternates} />
            <Label for="chart-alternates" class="cursor-pointer text-xs font-normal">
              {mode === 'typing' ? 'Alternate keys' : 'Alternate spellings'}
            </Label>
          </div>
          <div class="space-y-1 pt-0.5">
            <div class="flex items-baseline justify-between">
              <p class="text-xs text-muted-foreground">Sections</p>
              {#if !is_default}
                <button
                  type="button"
                  onclick={reset}
                  class="text-[11px] text-primary underline-offset-4 hover:underline"
                >
                  Reset
                </button>
              {/if}
            </div>
            <div class="grid grid-cols-2 gap-x-2 gap-y-1">
              {#each available as part (part.id)}
                <div class="flex items-center gap-1.5">
                  <Checkbox
                    id="chart-part-{part.id}"
                    checked={parts.includes(part.id)}
                    onCheckedChange={(v) => togglePart(part.id, v === true)}
                  />
                  <Label
                    for="chart-part-{part.id}"
                    class="cursor-pointer text-[11px] leading-tight font-normal">{part.label}</Label
                  >
                </div>
              {/each}
            </div>
          </div>
        </Accordion.Content>
      </Accordion.Item>
    </Accordion.Root>

    <div class="sticky bottom-0 space-y-1.5 border-t bg-popover p-3">
      <Button
        class="h-8 w-full"
        size="sm"
        onclick={download}
        disabled={!layout || busy || chosen.length === 0}
      >
        {#if busy}
          <LoaderCircle class="size-4 animate-spin" />
          Preparing…
        {:else}
          <Download class="size-4" />
          Download {format === 'pdf' ? 'PDF' : 'image'}
        {/if}
      </Button>
      {#if chosen.length === 0}
        <p class="text-[11px] text-muted-foreground">Choose at least one section.</p>
      {:else if error}
        <p class="text-[11px] text-destructive">{error}</p>
      {/if}
    </div>
  </Popover.Content>
</Popover.Root>

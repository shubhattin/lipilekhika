package com.shubhattin.lipilekhika.ui.typinghelp.chart

import com.shubhattin.lipilekhika.ui.typinghelp.Cell
import com.shubhattin.lipilekhika.ui.typinghelp.Group
import com.shubhattin.lipilekhika.ui.typinghelp.HelpLayout
import com.shubhattin.lipilekhika.ui.typinghelp.SectionId
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max

/*
 * The downloadable chart of the typing help, a port of the web app's
 * `docs/docs-and-web-client/src/components/typing_help/chart/chart_layout.ts`: a compact, printable
 * sheet of the letters (with their keys, or their counterparts in the compared script), saved as a
 * PNG or a PDF.
 *
 * This file is the pure part: which groups go in, where each card sits and how the blocks are split
 * into pages. Every length is in PDF points (1/72 inch). Drawing is in `ChartDraw.kt`.
 */

enum class ChartFormat(val extension: String, val mime: String) {
    PNG("png", "image/png"),
    PDF("pdf", "application/pdf"),
}

enum class ChartTheme {
    COLOR,
    MONO,
}

enum class PaperSize(val width: Float, val height: Float, val label: String) {
    A4(595.28f, 841.89f, "A4"),
    LETTER(612f, 792f, "Letter"),
}

enum class ChartMode {
    TYPING,
    COMPARE,
}

enum class ToneId {
    SKY,
    ROSE,
    EMERALD,
    VIOLET,
    AMBER,
    FUCHSIA,
}

/** Each group is coloured by what it holds, the same colours as the typing help */
fun toneIdOf(section: SectionId, group: String): ToneId =
    when (section) {
        SectionId.SVARA -> ToneId.SKY
        SectionId.VYANJANA -> if (group == "conjuncts") ToneId.EMERALD else ToneId.ROSE
        SectionId.OTHER -> if (group == "numerals") ToneId.VIOLET else ToneId.AMBER
        SectionId.SPECIAL -> if (group == "signs") ToneId.SKY else ToneId.FUCHSIA
    }

/** What can be put in the chart, a few groups of the layout make one choice (the vargas) */
data class ChartPart(
    val id: String,
    val label: String,
    val groups: List<Pair<SectionId, String>>,
    /** in the default chart: the letters a learner needs, which fit on one page */
    val default: Boolean,
)

private fun vy(vararg ids: String) = ids.map { SectionId.VYANJANA to it }

val CHART_PARTS =
    listOf(
        ChartPart("svara", "Svara (vowels)", listOf(SectionId.SVARA to "svara"), true),
        ChartPart("vargas", "Vargas (ka to ma)", vy("ka", "cha", "Ta", "ta", "pa"), true),
        ChartPart("antahstha-ushma", "Semivowels and sibilants", vy("antahstha", "ushma"), true),
        // ळ, and the letters of the southern scripts (ழ ற ன)
        ChartPart("additional", "Additional consonants", vy("extra"), true),
        ChartPart("conjuncts", "Common conjuncts", vy("conjuncts"), true),
        ChartPart("yogavaha", "Ayogavāha", listOf(SectionId.OTHER to "yogavaha"), true),
        ChartPart("numerals", "Numerals", listOf(SectionId.OTHER to "numerals"), true),
        ChartPart("nukta", "Nukta forms", vy("nukta"), false),
        ChartPart("symbols", "Symbols", listOf(SectionId.OTHER to "symbols"), false),
        ChartPart("punctuation", "Punctuation", listOf(SectionId.OTHER to "punctuation"), false),
        ChartPart("vedic", "Vedic accents", listOf(SectionId.OTHER to "vedic"), false),
        ChartPart("signs", "Standalone mātrā signs", listOf(SectionId.SPECIAL to "signs"), false),
        ChartPart("extra", "Extra characters", listOf(SectionId.SPECIAL to "extra"), false),
        ChartPart("unlisted", "Other characters", listOf(SectionId.SPECIAL to "unlisted"), false),
    )

val DEFAULT_PARTS: Set<String> = CHART_PARTS.filter { it.default }.map { it.id }.toSet()

private fun HelpLayout.has(section: SectionId, group: String) = sections.any { s ->
    s.id == section && s.groups.any { it.id == group }
}

/** The parts this layout has something for */
fun availableParts(layout: HelpLayout): List<ChartPart> = CHART_PARTS.filter { part ->
    part.groups.any { (s, g) -> layout.has(s, g) }
}

/** The layout with only the groups of the chosen parts */
fun selectGroups(layout: HelpLayout, parts: Set<String>): HelpLayout {
    val keep = CHART_PARTS.filter { it.id in parts }.flatMap { it.groups }.toSet()
    return layout.copy(
        controls = null,
        sections =
            layout.sections
                .map { section ->
                    section.copy(
                        groups =
                            section.groups
                                .filter { (section.id to it.id) in keep }
                                // the hint of the numerals is about a setting of the app
                                .map { if (it.id == "numerals") it.copy(hint = null) else it }
                    )
                }
                .filter { it.groups.isNotEmpty() },
    )
}

private fun slug(text: String) = text.lowercase().replace(Regex("[^a-z0-9]+"), "-").trim('-')

/** `devanagari-typing-chart.pdf`, `devanagari-vs-romanized.png` */
fun chartFileName(script: String, compare: String?, format: ChartFormat): String {
    val name =
        if (compare != null) "${slug(script)}-vs-${slug(compare)}"
        else "${slug(script)}-typing-chart"
    return "$name.${format.extension}"
}

// ---- geometry ----

const val MARGIN = 30f
const val HEADER_HEIGHT = 50f
const val FOOTER_HEIGHT = 18f
const val CONTENT_TOP = MARGIN + HEADER_HEIGHT

/** width of the varga names before their rows */
private const val VARGA_LABEL = 46f

/** space between two groups side by side */
private const val GROUP_GAP = 14f

/** space between two cards */
const val CELL_GAP = 4f
private const val SECTION_TITLE = 20f
private const val GROUP_TITLE = 13f
private const val BLOCK_GAP = 8f
private const val SECTION_GAP = 10f

/** the letters of the right panel beside the vargas */
private const val PANEL_COLS = 4

/** the smallest a chart is made to keep it on one page, below it the chart is split */
const val MIN_FIT_SCALE = 0.8f

/** The rows of a card: the letter, then its key (or the compared letter), then the alternates */
data class CellSize(val glyph: Float, val second: Float, val alternates: Float, val pad: Float)

fun cellRows(mode: ChartMode) =
    when (mode) {
        ChartMode.TYPING -> CellSize(27f, 13f, 9f, 4f)
        ChartMode.COMPARE -> CellSize(27f, 21f, 9f, 4f)
    }

data class ChartOptions(val mode: ChartMode, val alternates: Boolean, val paper: PaperSize)

data class PlacedCell(
    val x: Float,
    val y: Float,
    val w: Float,
    val h: Float,
    val cell: Cell?,
    val tone: ToneId,
    /** the card has a line for the alternates */
    val alternatesRow: Boolean,
)

enum class TextKind {
    SECTION,
    GROUP,
    VARGA,
}

data class PlacedText(
    val x: Float,
    val y: Float,
    val kind: TextKind,
    val text: String,
    val hint: String?,
    val tone: ToneId,
    /** the varga name is centered on its row */
    val h: Float = 0f,
    /** the width of the group under a group title, its hint stays in it */
    val w: Float = Float.POSITIVE_INFINITY,
)

/** A piece of the chart which is never split between pages */
data class Block(
    val height: Float,
    val cells: List<PlacedCell>,
    val texts: List<PlacedText>,
    val gapBefore: Float,
)

private fun hasAlternates(cells: List<Cell?>, opts: ChartOptions) =
    opts.alternates &&
        cells.filterNotNull().any {
            when (opts.mode) {
                ChartMode.TYPING -> it.main.alternates.isNotEmpty()
                ChartMode.COMPARE -> it.other?.alternates?.isNotEmpty() == true
            }
        }

private fun cellHeight(opts: ChartOptions, alternatesRow: Boolean): Float {
    val s = cellRows(opts.mode)
    return s.pad * 2 + s.glyph + s.second + if (alternatesRow) s.alternates else 0f
}

/** The width of a card, so that the vargas, a gap and the right panel fill the page */
fun cellPitch(paper: PaperSize) =
    (paper.width - 2 * MARGIN - VARGA_LABEL - GROUP_GAP + CELL_GAP) / (5 + PANEL_COLS)

/** The cards of a group in rows, as even as they can be (18 svaras: 2 rows of 9) */
private fun gridCols(group: Group, max: Int): Int {
    group.columns?.let {
        return it
    }
    val n = max(group.cells.size, 1)
    val rows = ceil(n / max.toFloat()).toInt()
    return ceil(n / rows.toFloat()).toInt()
}

private class GroupBox(
    section: SectionId,
    val group: Group,
    maxCols: Int,
    withTitle: Boolean,
    opts: ChartOptions,
) {
    val pitch = cellPitch(opts.paper)
    val cols = gridCols(group, maxCols)
    private val rows = ceil(group.cells.size / cols.toFloat()).toInt()
    val alternatesRow = hasAlternates(group.cells, opts)
    val cellH = cellHeight(opts, alternatesRow)
    val titleH = if (withTitle) GROUP_TITLE else 0f
    val tone = toneIdOf(section, group.id)
    val width = cols * pitch - CELL_GAP
    val height = titleH + rows * (cellH + CELL_GAP) - CELL_GAP

    fun place(x: Float, y: Float, cells: MutableList<PlacedCell>, texts: MutableList<PlacedText>) {
        if (titleH > 0f) {
            texts += PlacedText(x, y, TextKind.GROUP, group.title, group.hint, tone, w = width)
        }
        group.cells.forEachIndexed { i, cell ->
            cells +=
                PlacedCell(
                    x = x + (i % cols) * pitch,
                    y = y + titleH + (i / cols) * (cellH + CELL_GAP),
                    w = pitch - CELL_GAP,
                    h = cellH,
                    cell = cell,
                    tone = tone,
                    alternatesRow = alternatesRow,
                )
        }
    }
}

/** Groups side by side while they fit in the width, one block per line */
private fun flowBlocks(
    section: SectionId,
    sectionTitle: String,
    groups: List<Group>,
    opts: ChartOptions,
): List<Block> {
    val width = opts.paper.width - 2 * MARGIN
    val maxCols = max(1, floor((width + CELL_GAP) / cellPitch(opts.paper)).toInt())
    val lines = mutableListOf<List<GroupBox>>()
    var line = mutableListOf<GroupBox>()
    var x = 0f
    for (group in groups) {
        val box = GroupBox(section, group, maxCols, group.title != sectionTitle, opts)
        if (line.isNotEmpty() && x + box.width > width) {
            lines += line
            line = mutableListOf()
            x = 0f
        }
        line += box
        x += box.width + GROUP_GAP
    }
    if (line.isNotEmpty()) lines += line
    return lines.map { items ->
        val cells = mutableListOf<PlacedCell>()
        val texts = mutableListOf<PlacedText>()
        var lx = 0f
        for (box in items) {
            box.place(lx, 0f, cells, texts)
            lx += box.width + GROUP_GAP
        }
        Block(items.maxOf { it.height }, cells, texts, BLOCK_GAP)
    }
}

/** The vargas as a square with their names before the rows, the other consonants beside it */
private fun vyanjanaBlocks(title: String, groups: List<Group>, opts: ChartOptions): List<Block> {
    val vargas = groups.filter { it.columns != null }
    val rest = groups.filter { it.columns == null }
    if (vargas.isEmpty()) return flowBlocks(SectionId.VYANJANA, title, rest, opts)

    val pitch = cellPitch(opts.paper)
    val cells = mutableListOf<PlacedCell>()
    val texts = mutableListOf<PlacedText>()
    var y = 0f
    for (group in vargas) {
        val box = GroupBox(SectionId.VYANJANA, group, 5, false, opts)
        box.place(VARGA_LABEL, y, cells, texts)
        texts += PlacedText(0f, y, TextKind.VARGA, group.title, group.hint, ToneId.ROSE, box.height)
        y += box.height + CELL_GAP
    }
    val leftHeight = y - CELL_GAP

    // the other consonants beside the vargas, a little longer than them at most
    val panelX = VARGA_LABEL + 5 * pitch - CELL_GAP + GROUP_GAP
    var py = 0f
    for (group in rest) {
        val box = GroupBox(SectionId.VYANJANA, group, PANEL_COLS, true, opts)
        box.place(panelX, py, cells, texts)
        py += box.height + BLOCK_GAP
    }
    return listOf(Block(max(leftHeight, py - BLOCK_GAP), cells, texts, BLOCK_GAP))
}

private fun Block.shifted(dy: Float) =
    copy(
        height = height + dy,
        cells = cells.map { it.copy(y = it.y + dy) },
        texts = texts.map { it.copy(y = it.y + dy) },
    )

/** The blocks of the chart from top to bottom, x from the left margin, y from the block top */
fun chartBlocks(layout: HelpLayout, opts: ChartOptions): List<Block> {
    val blocks = mutableListOf<Block>()
    for (section in layout.sections) {
        val sectionBlocks =
            if (section.id == SectionId.VYANJANA)
                vyanjanaBlocks(section.title, section.groups, opts)
            else flowBlocks(section.id, section.title, section.groups, opts)
        if (sectionBlocks.isEmpty()) continue
        // the title of the section stays with its first line
        val first = sectionBlocks.first().shifted(SECTION_TITLE)
        val title =
            PlacedText(
                0f,
                0f,
                TextKind.SECTION,
                section.title,
                section.hint,
                toneIdOf(section.id, section.groups.firstOrNull()?.id ?: ""),
            )
        blocks +=
            first.copy(
                texts = listOf(title) + first.texts,
                gapBefore = if (blocks.isEmpty()) 0f else SECTION_GAP,
            )
        blocks += sectionBlocks.drop(1)
    }
    return blocks
}

/**
 * A page of blocks, `y` from the top of the content (below the header). The content is drawn at
 * [scale], a chart a little too long for a page is made smaller to fit on it.
 */
data class Page(val scale: Float, val blocks: List<Pair<Float, Block>>)

private fun stack(blocks: List<Block>): List<Pair<Float, Block>> {
    var y = 0f
    return blocks.mapIndexed { i, block ->
        val start = if (i == 0) 0f else y + block.gapBefore
        y = start + block.height
        start to block
    }
}

private fun List<Pair<Float, Block>>.height() =
    lastOrNull()?.let { it.first + it.second.height } ?: 0f

/** The blocks on pages of [pageHeight], or all on one page when there is no height */
fun paginate(blocks: List<Block>, pageHeight: Float? = null): List<Page> {
    val all = stack(blocks)
    if (pageHeight == null) return listOf(Page(1f, all))
    val room = pageHeight - CONTENT_TOP - FOOTER_HEIGHT - MARGIN
    val total = all.height()
    if (total <= room) return listOf(Page(1f, all))
    if (total * MIN_FIT_SCALE <= room) return listOf(Page(room / total, all))

    val pages = mutableListOf<Page>()
    var page = mutableListOf<Block>()
    var y = 0f
    for (block in blocks) {
        val start = if (page.isEmpty()) 0f else y + block.gapBefore
        if (page.isNotEmpty() && start + block.height > room) {
            pages += Page(1f, stack(page))
            page = mutableListOf(block)
            y = block.height
            continue
        }
        page += block
        y = start + block.height
    }
    if (page.isNotEmpty()) pages += Page(1f, stack(page))
    return pages
}

/** The height of a page which has all of its blocks (the image) */
fun contentHeight(page: Page) =
    CONTENT_TOP + page.blocks.height() * page.scale + FOOTER_HEIGHT + MARGIN

/** The number of pages the PDF would have, for the hint in the download menu */
fun pdfPageCount(layout: HelpLayout, opts: ChartOptions, parts: Set<String>) =
    paginate(chartBlocks(selectGroups(layout, parts), opts), opts.paper.height).size

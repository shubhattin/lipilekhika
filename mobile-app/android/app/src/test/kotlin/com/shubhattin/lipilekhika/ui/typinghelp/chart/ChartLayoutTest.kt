package com.shubhattin.lipilekhika.ui.typinghelp.chart

import com.shubhattin.lipilekhika.ui.typinghelp.Cell
import com.shubhattin.lipilekhika.ui.typinghelp.CompareText
import com.shubhattin.lipilekhika.ui.typinghelp.Glyph
import com.shubhattin.lipilekhika.ui.typinghelp.Group
import com.shubhattin.lipilekhika.ui.typinghelp.HelpLayout
import com.shubhattin.lipilekhika.ui.typinghelp.Section
import com.shubhattin.lipilekhika.ui.typinghelp.SectionId
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The chart's layout (no Android or Rust needed): a layout with the groups and sizes of the
 * Devanagari typing help, its cells with alternates where Devanagari has them.
 */
class ChartLayoutTest {
    private fun cell(id: String, alternates: Int = 0, compare: Boolean = false) =
        Cell(
            id = id,
            main = Glyph(id, id, List(alternates) { "$id$it" }),
            other =
                if (compare) CompareText(id, alternates = List(alternates) { "$id$it" }) else null,
        )

    private fun group(id: String, size: Int, compare: Boolean, columns: Int? = null) =
        Group(
            id,
            id,
            cells = List(size) { cell("$id$it", alternates = it % 2, compare = compare) },
            columns = columns,
        )

    private fun layout(compare: Boolean) =
        HelpLayout(
            script = "Devanagari",
            compare = if (compare) "Romanized" else null,
            brahmic = true,
            controls = null,
            sections =
                listOf(
                        Section(
                            SectionId.SVARA,
                            "Svara",
                            "vowels",
                            listOf(
                                Group(
                                    "svara",
                                    "Svara",
                                    cells = List(18) { cell("s$it", 1, compare) },
                                )
                            ),
                        ),
                        Section(
                            SectionId.VYANJANA,
                            "Vyañjana",
                            "consonants",
                            listOf("ka", "cha", "Ta", "ta", "pa").map {
                                group(it, 5, compare, columns = 5)
                            } +
                                listOf(
                                    group("antahstha", 4, compare),
                                    group("ushma", 4, compare),
                                    group("extra", 4, compare),
                                    group("nukta", 8, compare),
                                    group("conjuncts", 4, compare),
                                ),
                        ),
                        Section(
                            SectionId.OTHER,
                            "Other",
                            null,
                            listOf(
                                group("yogavaha", 3, compare),
                                group("symbols", 5, compare),
                                group("numerals", 10, compare),
                                group("punctuation", 2, compare),
                                group("vedic", 4, compare),
                            ),
                        ),
                        Section(
                            SectionId.SPECIAL,
                            "Special",
                            null,
                            if (compare) emptyList()
                            else listOf(group("signs", 15, false), group("extra", 21, false)),
                        ),
                    )
                    .filter { it.groups.isNotEmpty() },
        )

    private val allOptions =
        ChartMode.entries.flatMap { mode ->
            PaperSize.entries.map { paper -> ChartOptions(mode, alternates = true, paper = paper) }
        }

    @Test
    fun theDefaultChartFitsOnOnePage() {
        for (opts in allOptions) {
            val l = layout(compare = opts.mode == ChartMode.COMPARE)
            assertEquals("$opts", 1, pdfPageCount(l, opts, DEFAULT_PARTS))
        }
    }

    @Test
    fun everyCardStaysInsideThePage() {
        val all = CHART_PARTS.map { it.id }.toSet()
        for (opts in allOptions) {
            val l = layout(compare = opts.mode == ChartMode.COMPARE)
            val pages = paginate(chartBlocks(selectGroups(l, all), opts), opts.paper.height)
            for (page in pages) {
                assertTrue(page.scale >= MIN_FIT_SCALE)
                for ((y, block) in page.blocks) {
                    assertTrue(
                        CONTENT_TOP + (y + block.height) * page.scale <=
                            opts.paper.height - MARGIN - FOOTER_HEIGHT + 0.01f
                    )
                    for (c in block.cells) {
                        assertTrue(c.x >= 0f)
                        assertTrue(MARGIN + c.x + c.w <= opts.paper.width - MARGIN + 0.01f)
                    }
                }
            }
        }
    }

    @Test
    fun cardsDoNotOverlap() {
        val opts = ChartOptions(ChartMode.TYPING, true, PaperSize.A4)
        val cells =
            chartBlocks(
                    selectGroups(layout(false), setOf("vargas", "antahstha-ushma", "nukta")),
                    opts,
                )
                .first()
                .cells
        for ((i, a) in cells.withIndex()) {
            for (b in cells.drop(i + 1)) {
                assertFalse(
                    a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
                )
            }
        }
    }

    @Test
    fun selection() {
        val selected = selectGroups(layout(false), setOf("svara", "numerals"))
        assertEquals(
            listOf(listOf("svara"), listOf("numerals")),
            selected.sections.map { s -> s.groups.map { it.id } },
        )
        // the hint of the numerals is about a setting of the app
        assertEquals(null, selected.sections[1].groups[0].hint)
        assertTrue(availableParts(layout(false)).any { it.id == "signs" })
        assertFalse(availableParts(layout(true)).any { it.id == "signs" })
        val all = CHART_PARTS.map { it.id }.toSet()
        assertTrue(
            pdfPageCount(layout(false), ChartOptions(ChartMode.TYPING, true, PaperSize.A4), all) > 1
        )
    }

    @Test
    fun fileNames() {
        assertEquals(
            "devanagari-typing-chart.pdf",
            chartFileName("Devanagari", null, ChartFormat.PDF),
        )
        assertEquals(
            "purna-devanagari-vs-harvard-kyoto.png",
            chartFileName("Purna-Devanagari", "Harvard-Kyoto", ChartFormat.PNG),
        )
    }
}

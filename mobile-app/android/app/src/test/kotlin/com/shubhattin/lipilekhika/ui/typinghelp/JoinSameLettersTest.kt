package com.shubhattin.lipilekhika.ui.typinghelp

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** The Compare tab shows a letter once, with all the letters it stands for in the other script */
class JoinSameLettersTest {
    private fun svara(
        id: String,
        main: String,
        sign: String,
        other: String,
        otherSign: String,
        alternates: List<String> = emptyList(),
    ) =
        Cell(
            id = id,
            main = Glyph(main, id, emptyList()),
            sign = Glyph(sign, id, emptyList()),
            other = CompareText(other, otherSign, alternates),
        )

    @Test
    fun devanagariVsTeluguShowsEOnce() {
        val cells =
            joinSameLetters(
                listOf(
                    svara("e", "ए", "े", "ఎ", "ె"),
                    svara("E", "ए", "े", "ఏ", "ే"),
                    svara("ai", "ऐ", "ै", "ఐ", "ై"),
                )
            )
        assertEquals(listOf("e", "ai"), cells.map { it.id })
        assertEquals("ఎ ◌ె, ఏ ◌ే", cells[0].other!!.formsText())
        assertEquals("ఐ ◌ై", cells[1].other!!.formsText())
    }

    @Test
    fun aScriptWithShortAndLongEKeepsThemApart() {
        // Telugu vs Devanagari: ఎ and ఏ are two letters, each with the one Devanagari ए
        val cells =
            joinSameLetters(listOf(svara("e", "ఎ", "ె", "ए", "े"), svara("E", "ఏ", "ే", "ए", "े")))
        assertEquals(2, cells.size)
        assertTrue(cells.all { it.other!!.more.isEmpty() })
    }

    @Test
    fun theSpellingsOfAllTheLettersAreKept() {
        val cells =
            joinSameLetters(
                listOf(
                    Cell(
                        "e",
                        Glyph("ए", "e", emptyList()),
                        other = CompareText("e", alternates = listOf("ê")),
                    ),
                    Cell(
                        "E",
                        Glyph("ए", "E", emptyList()),
                        other = CompareText("E", alternates = listOf("e", "ai")),
                    ),
                )
            )
        val other = cells.single().other!!
        assertEquals("e, E", other.formsText())
        // a letter is not repeated as a spelling of another one
        assertEquals(listOf("ê", "ai"), other.alternates)
    }

    @Test
    fun theEmptySlotsAreDropped() {
        assertEquals(1, joinSameLetters(listOf(null, svara("a", "अ", "", "అ", ""), null)).size)
    }
}

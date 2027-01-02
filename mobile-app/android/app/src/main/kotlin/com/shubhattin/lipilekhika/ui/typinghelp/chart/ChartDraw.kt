package com.shubhattin.lipilekhika.ui.typinghelp.chart

import android.content.res.AssetManager
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.DashPathEffect
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.pdf.PdfDocument
import com.shubhattin.lipilekhika.ui.theme.ScriptFonts
import com.shubhattin.lipilekhika.ui.typinghelp.HelpLayout
import com.shubhattin.lipilekhika.ui.typinghelp.displayText
import com.shubhattin.lipilekhika.ui.typinghelp.isInvisible
import java.io.ByteArrayOutputStream
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sqrt

/*
 * Draws the chart, the same as the web app's `chart/draw.ts`, with the Android canvas (which shapes
 * the Indic text): on a bitmap for the PNG, and on the pages of a `PdfDocument` for the PDF, where
 * the text stays text.
 */

data class ExportOptions(
    val chart: ChartOptions,
    val format: ChartFormat,
    val theme: ChartTheme,
    /** the chosen [CHART_PARTS] */
    val parts: Set<String>,
)

private class Palette(val fill: Int, val border: Int, val glyph: Int, val accent: Int)

private fun rgb(v: Long) = (0xFF000000 or v).toInt()

private fun colors(tone: ToneId) =
    when (tone) {
        ToneId.SKY -> Palette(rgb(0xf0f9ff), rgb(0xbae6fd), rgb(0x0369a1), rgb(0x0ea5e9))
        ToneId.ROSE -> Palette(rgb(0xfff1f2), rgb(0xfecdd3), rgb(0xbe123c), rgb(0xf43f5e))
        ToneId.EMERALD -> Palette(rgb(0xecfdf5), rgb(0xa7f3d0), rgb(0x047857), rgb(0x10b981))
        ToneId.VIOLET -> Palette(rgb(0xf5f3ff), rgb(0xddd6fe), rgb(0x6d28d9), rgb(0x8b5cf6))
        ToneId.AMBER -> Palette(rgb(0xfffbeb), rgb(0xfde68a), rgb(0xb45309), rgb(0xf59e0b))
        ToneId.FUCHSIA -> Palette(rgb(0xfdf4ff), rgb(0xf5d0fe), rgb(0xa21caf), rgb(0xd946ef))
    }

private val MONO = Palette(rgb(0xffffff), rgb(0xa1a1aa), rgb(0x000000), rgb(0x27272a))
private val WHITE = rgb(0xffffff)
private val INK = rgb(0x18181b)
private val SOFT_INK = rgb(0x3f3f46)
private val MUTED = rgb(0x71717a)
private val LINE = rgb(0xd4d4d8)
private val KEY_FILL = rgb(0xf4f4f5)
private val KEY_BORDER = rgb(0xa1a1aa)

/** Draws the charts of the typing help, with the bundled fonts */
class ChartRenderer(private val assets: AssetManager) {
    /** Noto Sans has the diacritics of the titles (Vyañjana, Ūṣma) */
    private val ui = ScriptFonts.typeface(assets, null)

    /** the keys: a monospace font, where `I` and `l` look apart */
    private val mono = Typeface.MONOSPACE

    private class Ctx(
        val canvas: Canvas,
        val layout: HelpLayout,
        val ex: ExportOptions,
        val font: Typeface,
        val otherFont: Typeface,
    ) {
        fun palette(tone: ToneId) = if (ex.theme == ChartTheme.MONO) MONO else colors(tone)
    }

    private val fill = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
    private val stroke = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
    private val text = Paint(Paint.ANTI_ALIAS_FLAG or Paint.SUBPIXEL_TEXT_FLAG)

    private fun textPaint(
        typeface: Typeface,
        size: Float,
        color: Int = INK,
        bold: Boolean = false,
        align: Paint.Align = Paint.Align.LEFT,
        alpha: Float = 1f,
    ): Paint = text.apply {
        this.typeface = typeface
        textSize = size
        this.color = color
        this.alpha = (alpha * 255).roundToInt()
        // the bundled fonts have no bold: a thin outline makes it (the fake bold flag is dropped
        // in a PDF)
        style = if (bold) Paint.Style.FILL_AND_STROKE else Paint.Style.FILL
        strokeWidth = if (bold) size * 0.045f else 0f
        textAlign = align
    }

    /** The size at which the text fits in [maxWidth] (at most [size]) */
    private fun fit(
        text: String,
        typeface: Typeface,
        size: Float,
        maxWidth: Float,
        bold: Boolean = false,
    ): Float {
        val width = textPaint(typeface, size, bold = bold).measureText(text)
        return if (width > maxWidth) max(3f, size * maxWidth / width) else size
    }

    private fun Canvas.roundRect(x: Float, y: Float, w: Float, h: Float, r: Float, color: Int) =
        drawRoundRect(RectF(x, y, x + w, y + h), r, r, fill.apply { this.color = color })

    private fun Canvas.roundRectStroke(
        x: Float,
        y: Float,
        w: Float,
        h: Float,
        r: Float,
        color: Int,
        width: Float,
        dashed: Boolean = false,
    ) {
        stroke.color = color
        stroke.strokeWidth = width
        stroke.pathEffect = if (dashed) DashPathEffect(floatArrayOf(2f, 2f), 0f) else null
        drawRoundRect(RectF(x, y, x + w, y + h), r, r, stroke)
        stroke.pathEffect = null
    }

    private fun Canvas.line(x1: Float, y1: Float, x2: Float, y2: Float, color: Int, width: Float) {
        stroke.color = color
        stroke.strokeWidth = width
        drawLine(x1, y1, x2, y2, stroke)
    }

    private fun drawLabel(c: Ctx, t: PlacedText, x: Float, y: Float) {
        val canvas = c.canvas
        val accent = c.palette(t.tone).accent
        when (t.kind) {
            TextKind.SECTION -> {
                canvas.drawCircle(x + 3.5f, y + 8.5f, 3.5f, fill.apply { color = accent })
                val p = textPaint(ui, 12.5f, bold = true)
                canvas.drawText(t.text, x + 11f, y + 13f, p)
                val w = p.measureText(t.text)
                t.hint?.let {
                    canvas.drawText(it, x + 11f + w + 6f, y + 13f, textPaint(ui, 8.5f, MUTED))
                }
            }
            TextKind.GROUP -> {
                canvas.roundRect(x, y + 1.5f, 2f, 8f, 1f, accent)
                val p = textPaint(ui, 8.5f, bold = true)
                canvas.drawText(t.text, x + 5f, y + 9f, p)
                val w = p.measureText(t.text)
                // the hint stays over its own group: smaller when it is a little too long, else
                // left out
                t.hint?.let {
                    val size = fit(it, ui, 7f, t.w - (5f + w + 4f))
                    if (size >= MIN_HINT_SIZE) {
                        canvas.drawText(it, x + 5f + w + 4f, y + 9f, textPaint(ui, size, MUTED))
                    }
                }
            }
            TextKind.VARGA -> {
                val mid = y + t.h / 2
                canvas.roundRect(x, mid - 9f, 2f, 18f, 1f, accent)
                val size = fit(t.text, ui, 8f, 40f, bold = true)
                canvas.drawText(t.text, x + 5f, mid - 1f, textPaint(ui, size, bold = true))
                t.hint?.let {
                    canvas.drawText(
                        it,
                        x + 5f,
                        mid + 7.5f,
                        textPaint(ui, fit(it, ui, 6.5f, 40f), MUTED),
                    )
                }
            }
        }
    }

    /** One line of small text, dropping the items which do not fit */
    private fun fitList(items: List<String>, paint: Paint, maxWidth: Float): String {
        val shown = mutableListOf<String>()
        for ((i, item) in items.withIndex()) {
            // room for the " …" too while more items are left
            val more = if (i < items.size - 1) " …" else ""
            if (paint.measureText((shown + item).joinToString("  ") + more) > maxWidth) break
            shown += item
        }
        if (shown.isEmpty()) return items.firstOrNull() ?: ""
        return shown.joinToString("  ") + if (shown.size < items.size) " …" else ""
    }

    private fun drawCell(c: Ctx, p: PlacedCell, x: Float, y: Float) {
        val canvas = c.canvas
        val cell = p.cell
        if (cell == null) {
            canvas.roundRectStroke(
                x + 0.3f,
                y + 0.3f,
                p.w - 0.6f,
                p.h - 0.6f,
                4f,
                LINE,
                0.6f,
                dashed = true,
            )
            return
        }
        val palette = c.palette(p.tone)
        val rows = cellRows(c.ex.chart.mode)
        val inner = p.w - 6f
        val cx = x + p.w / 2
        canvas.roundRect(x + 0.375f, y + 0.375f, p.w - 0.75f, p.h - 0.75f, 4f, palette.fill)
        canvas.roundRectStroke(
            x + 0.375f,
            y + 0.375f,
            p.w - 0.75f,
            p.h - 0.75f,
            4f,
            palette.border,
            0.75f,
        )

        // the letter, with its mAtrA sign
        var rowY = y + rows.pad
        val glyphBase = rowY + rows.glyph * 0.72f
        if (isInvisible(cell.main.text)) {
            val label = cell.label ?: "?"
            val size = fit(label, ui, 7f, inner, bold = true)
            canvas.drawText(
                label,
                cx,
                rowY + rows.glyph / 2 + 2.5f,
                textPaint(ui, size, MUTED, bold = true, align = Paint.Align.CENTER),
            )
        } else {
            val main = displayText(cell.main.text)
            val sign = cell.sign?.let { displayText(it.text) }
            val gap = if (sign != null) 4f else 0f
            val base = textPaint(c.font, 19f)
            val wMain = base.measureText(main)
            val wSign = sign?.let { base.measureText(it) } ?: 0f
            val total = wMain + gap + wSign
            val k = if (total > inner) inner / total else 1f
            val left = cx - total * k / 2
            canvas.drawText(main, left, glyphBase, textPaint(c.font, 19f * k, palette.glyph))
            if (sign != null) {
                canvas.drawText(
                    sign,
                    left + (wMain + gap) * k,
                    glyphBase,
                    textPaint(c.font, 19f * k, palette.glyph, alpha = 0.7f),
                )
            }
        }
        rowY += rows.glyph

        // the key, or the letter of the compared script
        val alternates: List<String>
        val altPaint: Paint
        when (c.ex.chart.mode) {
            ChartMode.TYPING -> {
                val key = cell.main.primary ?: ""
                val size = fit(key, mono, 8.5f, inner - 6f, bold = true)
                val kw = min(textPaint(mono, size, bold = true).measureText(key) + 7f, inner)
                val kh = 11.5f
                canvas.roundRect(cx - kw / 2, rowY, kw, kh, 2f, KEY_FILL)
                canvas.roundRectStroke(cx - kw / 2, rowY, kw, kh, 2f, KEY_BORDER, 0.6f)
                // the thicker lower edge of a key
                canvas.line(
                    cx - kw / 2 + 1.5f,
                    rowY + kh,
                    cx + kw / 2 - 1.5f,
                    rowY + kh,
                    KEY_BORDER,
                    1.2f,
                )
                canvas.drawText(
                    key,
                    cx,
                    rowY + kh / 2 + size * 0.36f,
                    textPaint(mono, size, INK, bold = true, align = Paint.Align.CENTER),
                )
                alternates = cell.main.alternates
                altPaint = textPaint(mono, 6.8f, MUTED, align = Paint.Align.CENTER)
            }
            ChartMode.COMPARE -> {
                canvas.line(cx - 9f, rowY, cx + 9f, rowY, LINE, 0.6f)
                val other = cell.other
                val hasText = !other?.text.isNullOrEmpty()
                // the letters joined with a comma (`e, ē`), made smaller when they do not fit
                val full = if (hasText) other!!.formsText() else "—"
                val size = fit(full, c.otherFont, 15f, inner)
                canvas.drawText(
                    full,
                    cx,
                    rowY + rows.second * 0.72f,
                    textPaint(
                        c.otherFont,
                        size,
                        if (hasText) SOFT_INK else MUTED,
                        align = Paint.Align.CENTER,
                    ),
                )
                alternates = other?.alternates ?: emptyList()
                altPaint = textPaint(c.otherFont, 7.5f, MUTED, align = Paint.Align.CENTER)
            }
        }
        rowY += rows.second

        if (p.alternatesRow && c.ex.chart.alternates && alternates.isNotEmpty()) {
            canvas.drawText(fitList(alternates, altPaint, inner), cx, rowY + 7.5f, altPaint)
        }
    }

    private fun drawPage(c: Ctx, page: Page, index: Int, count: Int, height: Float) {
        val canvas = c.canvas
        val width = c.ex.chart.paper.width
        canvas.drawRect(0f, 0f, width, height, fill.apply { color = WHITE })

        // header
        val right = width - MARGIN
        val script = c.layout.script
        val compare = c.layout.compare
        val title = if (compare != null) "$script  –  $compare" else script
        val titleSize = fit(title, ui, 19f, width - 2 * MARGIN - 110f, bold = true)
        canvas.drawText(title, MARGIN, MARGIN + 17f, textPaint(ui, titleSize, bold = true))
        var subtitle =
            if (compare != null) "Each letter of $script with the same letter in $compare below it"
            else "Typing chart: type the key shown under a letter to get it"
        if (index > 0) subtitle += " (continued)"
        canvas.drawText(subtitle, MARGIN, MARGIN + 31f, textPaint(ui, 8.5f, MUTED))
        canvas.drawText(
            "Lipi Lekhika",
            right,
            MARGIN + 13f,
            textPaint(ui, 10f, bold = true, align = Paint.Align.RIGHT),
        )
        canvas.drawText(
            "lipilekhika.in",
            right,
            MARGIN + 24f,
            textPaint(ui, 7.5f, MUTED, align = Paint.Align.RIGHT),
        )
        canvas.line(
            MARGIN,
            MARGIN + HEADER_HEIGHT - 12f,
            right,
            MARGIN + HEADER_HEIGHT - 12f,
            LINE,
            0.6f,
        )

        // a chart made smaller to fit on the page stays in the middle
        canvas.save()
        canvas.translate(MARGIN + (width - 2 * MARGIN) * (1 - page.scale) / 2, CONTENT_TOP)
        canvas.scale(page.scale, page.scale)
        for ((y, block) in page.blocks) {
            for (t in block.texts) drawLabel(c, t, t.x, y + t.y)
            for (cell in block.cells) drawCell(c, cell, cell.x, y + cell.y)
        }
        canvas.restore()

        // footer
        val footerY = height - MARGIN - FOOTER_HEIGHT + 12f
        if (c.ex.chart.mode == ChartMode.TYPING) {
            val note =
                if (c.ex.chart.alternates)
                    "Keys are case sensitive. The smaller keys under a letter type it too."
                else "Keys are case sensitive."
            canvas.drawText(note, MARGIN, footerY, textPaint(ui, 7f, MUTED))
        }
        if (count > 1) {
            canvas.drawText(
                "${index + 1} / $count",
                right,
                footerY,
                textPaint(ui, 7f, MUTED, align = Paint.Align.RIGHT),
            )
        }
    }

    private fun prepare(full: HelpLayout, ex: ExportOptions): Pair<HelpLayout, List<Block>> {
        val layout = selectGroups(full, ex.parts)
        return layout to chartBlocks(layout, ex.chart)
    }

    private fun ctx(canvas: Canvas, layout: HelpLayout, ex: ExportOptions) =
        Ctx(
            canvas,
            layout,
            ex,
            ScriptFonts.typeface(assets, layout.script),
            ScriptFonts.typeface(assets, layout.compare ?: layout.script),
        )

    /** A page drawn on a bitmap of [scale] pixels per point */
    private fun bitmap(
        layout: HelpLayout,
        ex: ExportOptions,
        page: Page,
        index: Int,
        count: Int,
        height: Float,
        scale: Float,
    ): Bitmap {
        val width = ex.chart.paper.width
        // the bitmaps stay under 16 megapixels
        val s = min(scale, sqrt(MAX_PIXELS / (width * height)))
        val bitmap =
            Bitmap.createBitmap(
                (width * s).roundToInt(),
                (height * s).roundToInt(),
                Bitmap.Config.ARGB_8888,
            )
        val canvas = Canvas(bitmap)
        canvas.scale(bitmap.width / width, bitmap.height / height)
        drawPage(ctx(canvas, layout, ex), page, index, count, height)
        return bitmap
    }

    /** The image is all of the chart on one page, as long as it needs to be */
    private fun imageHeight(page: Page, ex: ExportOptions) =
        max(contentHeight(page), ex.chart.paper.width * 0.5f)

    /** The pages as bitmaps: the image, or each page of the PDF (for the preview) */
    // one chart at a time: the paints are shared
    @Synchronized
    fun bitmaps(full: HelpLayout, ex: ExportOptions, scale: Float): List<Bitmap> {
        val (layout, blocks) = prepare(full, ex)
        return when (ex.format) {
            ChartFormat.PNG -> {
                val page = paginate(blocks).first()
                listOf(bitmap(layout, ex, page, 0, 1, imageHeight(page, ex), scale))
            }
            ChartFormat.PDF -> {
                val height = ex.chart.paper.height
                val pages = paginate(blocks, height)
                pages.mapIndexed { i, page ->
                    bitmap(layout, ex, page, i, pages.size, height, scale)
                }
            }
        }
    }

    /** The chart as the file to save: a PNG, or a PDF with its text as text */
    @Synchronized
    fun render(full: HelpLayout, ex: ExportOptions): ByteArray =
        when (ex.format) {
            ChartFormat.PNG -> {
                val bitmap = bitmaps(full, ex, 3f).first()
                ByteArrayOutputStream()
                    .also {
                        bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)
                        bitmap.recycle()
                    }
                    .toByteArray()
            }
            ChartFormat.PDF -> pdf(full, ex)
        }

    private fun pdf(full: HelpLayout, ex: ExportOptions): ByteArray {
        val (layout, blocks) = prepare(full, ex)
        val paper = ex.chart.paper
        val pages = paginate(blocks, paper.height)
        val document = PdfDocument()
        try {
            pages.forEachIndexed { i, page ->
                // the page is in points, the units of the chart
                val info =
                    PdfDocument.PageInfo.Builder(
                            paper.width.roundToInt(),
                            paper.height.roundToInt(),
                            i + 1,
                        )
                        .create()
                val pdfPage = document.startPage(info)
                drawPage(ctx(pdfPage.canvas, layout, ex), page, i, pages.size, paper.height)
                document.finishPage(pdfPage)
            }
            return ByteArrayOutputStream().also { document.writeTo(it) }.toByteArray()
        } finally {
            document.close()
        }
    }

    private companion object {
        const val MAX_PIXELS = 16_000_000f

        /** below it a group's hint is left out */
        const val MIN_HINT_SIZE = 5.5f
    }
}

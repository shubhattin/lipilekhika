package com.shubhattin.lipilekhika.ui.typinghelp.chart

import android.graphics.Bitmap
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material.icons.outlined.PictureAsPdf
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.shubhattin.lipilekhika.ui.theme.LocalLipiColors
import com.shubhattin.lipilekhika.ui.typinghelp.HelpLayout
import com.shubhattin.lipilekhika.ui.typinghelp.loadLayout
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/*
 * The Download menu of the typing help, the same as the web app's `TypingHelpDownload.svelte`: the
 * chart as an image or a PDF, a preview of it, and under "More options" the colours, the paper, the
 * alternates and the sections. On the phone the menu is a bottom sheet, the file is saved with the
 * system's file picker.
 */

internal enum class Busy {
    PREVIEW,
    DOWNLOAD,
}

internal class Preview(val bitmaps: List<Bitmap>, val name: String, val format: ChartFormat)

/** The choices of the menu, kept while the typing help is open */
@Stable
class ChartMenuState(showAlternates: Boolean) {
    var open by mutableStateOf(false)
    var format by mutableStateOf(ChartFormat.PNG)
    var theme by mutableStateOf(ChartTheme.COLOR)
    var paper by mutableStateOf(PaperSize.A4)
    var parts by mutableStateOf(DEFAULT_PARTS)
    /** follows "Show alternate keys" of the typing help */
    var alternates by mutableStateOf(showAlternates)
    var more by mutableStateOf(false)
    internal var busy by mutableStateOf<Busy?>(null)
    internal var preview by mutableStateOf<Preview?>(null)

    fun isDefault(available: List<ChartPart>) =
        theme == ChartTheme.COLOR &&
            paper == PaperSize.A4 &&
            available.all { (it.id in parts) == it.default }

    fun reset(showAlternates: Boolean) {
        theme = ChartTheme.COLOR
        paper = PaperSize.A4
        parts = DEFAULT_PARTS
        alternates = showAlternates
    }
}

/** The Download button of the typing help's controls */
@Composable
fun ChartDownloadButton(enabled: Boolean, onClick: () -> Unit, label: Boolean) {
    val colors = LocalLipiColors.current
    Row(
        Modifier.height(36.dp)
            .clip(MaterialTheme.shapes.medium)
            .border(1.dp, colors.border, MaterialTheme.shapes.medium)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = if (label) 12.dp else 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Icon(Icons.Outlined.Download, "Download chart", Modifier.size(18.dp))
        if (label) Text("Download", style = MaterialTheme.typography.labelLarge, maxLines = 1)
    }
}

/**
 * The menu, the preview and the saving of the chart of [layout] (the layout of the open tab, null
 * while it loads)
 */
@Composable
fun ChartDownload(
    layout: HelpLayout?,
    mode: ChartMode,
    showAlternates: Boolean,
    state: ChartMenuState,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val renderer = remember { ChartRenderer(context.assets) }

    // what the file picker saves when it comes back, kept as text: the activity is made again
    // when the phone turns while the picker is open
    var pending by rememberSaveable { mutableStateOf<ArrayList<String>?>(null) }
    val save: (android.net.Uri?) -> Unit = save@{ uri ->
        val saved = pending ?: return@save
        pending = null
        if (uri == null) return@save
        val (script, compare, ex) = decodePending(saved)
        state.busy = Busy.DOWNLOAD
        scope.launch {
            val ok =
                withContext(Dispatchers.Default) {
                    runCatching {
                        val bytes = renderer.render(loadLayout(script, compare), ex)
                        context.contentResolver.openOutputStream(uri)?.use { it.write(bytes) }
                            ?: error("no output")
                    }
                        .isSuccess
                }
            state.busy = null
            Toast.makeText(
                    context,
                    if (ok) "Saved the chart" else "Couldn't save the chart",
                    Toast.LENGTH_SHORT,
                )
                .show()
        }
    }
    val savePng =
        rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("image/png"), save)
    val savePdf =
        rememberLauncherForActivityResult(
            ActivityResultContracts.CreateDocument("application/pdf"),
            save,
        )

    fun options() =
        ExportOptions(
            ChartOptions(mode, state.alternates, state.paper),
            state.format,
            state.theme,
            state.parts,
        )

    fun download() {
        val chartLayout = layout ?: return
        if (state.busy != null) return
        val ex = options()
        pending = encodePending(chartLayout.script, chartLayout.compare, ex)
        state.open = false
        val name = chartFileName(chartLayout.script, chartLayout.compare, ex.format)
        when (ex.format) {
            ChartFormat.PNG -> savePng.launch(name)
            ChartFormat.PDF -> savePdf.launch(name)
        }
    }

    fun preview() {
        val chartLayout = layout ?: return
        if (state.busy != null) return
        val ex = options()
        state.busy = Busy.PREVIEW
        scope.launch {
            val bitmaps =
                withContext(Dispatchers.Default) {
                    runCatching { renderer.bitmaps(chartLayout, ex, 2f) }.getOrNull()
                }
            state.busy = null
            if (bitmaps == null) {
                Toast.makeText(context, "Couldn't make the preview", Toast.LENGTH_SHORT).show()
                return@launch
            }
            state.preview =
                Preview(
                    bitmaps,
                    chartFileName(chartLayout.script, chartLayout.compare, ex.format),
                    ex.format,
                )
            state.open = false
        }
    }

    if (state.open && layout != null) {
        ChartMenuSheet(
            layout = layout,
            mode = mode,
            showAlternates = showAlternates,
            state = state,
            onPreview = ::preview,
            onDownload = ::download,
            onDismiss = { state.open = false },
        )
    }
    state.preview?.let { shown ->
        // closing the preview goes back to the menu, a download from it closes both (the
        // bitmaps are left to the garbage collector: recycled here, the dialog could still draw
        // them once)
        fun close(reopen: Boolean) {
            state.preview = null
            if (reopen) state.open = true
        }
        ChartPreviewDialog(
            preview = shown,
            onClose = { close(reopen = true) },
            onDownload = {
                close(reopen = false)
                download()
            },
        )
    }
}

private fun encodePending(script: String, compare: String?, ex: ExportOptions) =
    arrayListOf(
        script,
        compare ?: "",
        ex.chart.mode.name,
        ex.chart.alternates.toString(),
        ex.chart.paper.name,
        ex.format.name,
        ex.theme.name,
        ex.parts.joinToString(","),
    )

private fun decodePending(saved: List<String>): Triple<String, String?, ExportOptions> =
    Triple(
        saved[0],
        saved[1].ifEmpty { null },
        ExportOptions(
            ChartOptions(
                ChartMode.valueOf(saved[2]),
                saved[3].toBoolean(),
                PaperSize.valueOf(saved[4]),
            ),
            ChartFormat.valueOf(saved[5]),
            ChartTheme.valueOf(saved[6]),
            saved[7].split(",").filter { it.isNotEmpty() }.toSet(),
        ),
    )

/** Two choices side by side, like the web app's segmented control */
@Composable
private fun <T> Segmented(
    value: T,
    options: List<Triple<T, String, ImageVector?>>,
    onChange: (T) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = LocalLipiColors.current
    Row(
        modifier.clip(MaterialTheme.shapes.medium).background(colors.muted).padding(3.dp),
        horizontalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        for ((v, label, icon) in options) {
            val active = v == value
            Row(
                Modifier.weight(1f)
                    .height(34.dp)
                    .clip(MaterialTheme.shapes.small)
                    .background(
                        if (active) MaterialTheme.colorScheme.surface else Color.Transparent
                    )
                    .selectable(selected = active, role = Role.RadioButton) { onChange(v) },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.Center,
            ) {
                val tint =
                    if (active) MaterialTheme.colorScheme.onSurface else colors.mutedForeground
                if (icon != null) {
                    Icon(icon, null, Modifier.size(16.dp), tint = tint)
                    Box(Modifier.width(6.dp))
                }
                Text(label, style = MaterialTheme.typography.labelLarge, color = tint, maxLines = 1)
            }
        }
    }
}

@Composable
private fun CheckRow(
    checked: Boolean,
    label: String,
    onChange: (Boolean) -> Unit,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier
            .clip(MaterialTheme.shapes.small)
            .toggleable(value = checked, role = Role.Checkbox, onValueChange = onChange)
            .padding(vertical = 4.dp, horizontal = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Checkbox(checked = checked, onCheckedChange = null, modifier = Modifier.size(20.dp))
        Text(label, style = MaterialTheme.typography.bodySmall)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ChartMenuSheet(
    layout: HelpLayout,
    mode: ChartMode,
    showAlternates: Boolean,
    state: ChartMenuState,
    onPreview: () -> Unit,
    onDownload: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = LocalLipiColors.current
    val available = remember(layout) { availableParts(layout) }
    val chosen = available.count { it.id in state.parts }
    val pages =
        remember(layout, mode, state.alternates, state.paper, state.parts) {
            pdfPageCount(layout, ChartOptions(mode, state.alternates, state.paper), state.parts)
        }
    val busy = state.busy
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        sheetMaxWidth = 480.dp,
        containerColor = MaterialTheme.colorScheme.surface,
    ) {
        Column(Modifier.fillMaxWidth().navigationBarsPadding()) {
            Column(
                Modifier.weight(1f, fill = false)
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 16.dp)
            ) {
                Text("Download chart", style = MaterialTheme.typography.titleMedium)
                Text(
                    if (mode == ChartMode.TYPING)
                        "The letters with their keys, to print or keep for learning."
                    else
                        "The letters side by side with the compared script, to learn one from the other.",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.mutedForeground,
                    modifier = Modifier.padding(top = 2.dp, bottom = 12.dp),
                )
                Segmented(
                    state.format,
                    listOf(
                        Triple(ChartFormat.PNG, "Image", Icons.Outlined.Image),
                        Triple(ChartFormat.PDF, "PDF", Icons.Outlined.PictureAsPdf),
                    ),
                    { state.format = it },
                )
                val hint = buildString {
                    append(
                        when {
                            state.format == ChartFormat.PDF && pages == 1 ->
                                "${state.paper.label}, fits on one page"
                            state.format == ChartFormat.PDF -> "${state.paper.label}, $pages pages"
                            pages == 1 -> "PNG, one page"
                            else -> "PNG, one long image. Choose PDF to print it on $pages pages."
                        }
                    )
                    if (chosen < available.size) append(" · $chosen of ${available.size} sections")
                }
                Text(
                    hint,
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.mutedForeground,
                    modifier = Modifier.padding(top = 6.dp, bottom = 8.dp),
                )
                HorizontalDivider(color = colors.border)
                Row(
                    Modifier.fillMaxWidth()
                        .clickable(role = Role.Button) { state.more = !state.more }
                        .padding(vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        "More options",
                        Modifier.weight(1f),
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.mutedForeground,
                    )
                    Icon(
                        if (state.more) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                        null,
                        tint = colors.mutedForeground,
                    )
                }
                AnimatedVisibility(state.more) {
                    Column(
                        Modifier.padding(bottom = 8.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                "Colours",
                                Modifier.width(64.dp),
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.mutedForeground,
                            )
                            Segmented(
                                state.theme,
                                listOf(
                                    Triple(ChartTheme.COLOR, "Colour", null),
                                    Triple(ChartTheme.MONO, "Black & white", null),
                                ),
                                { state.theme = it },
                                Modifier.weight(1f),
                            )
                        }
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                "Paper",
                                Modifier.width(64.dp),
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.mutedForeground,
                            )
                            Segmented(
                                state.paper,
                                listOf(
                                    Triple(PaperSize.A4, "A4", null),
                                    Triple(PaperSize.LETTER, "Letter", null),
                                ),
                                { state.paper = it },
                                Modifier.weight(1f),
                            )
                        }
                        CheckRow(
                            state.alternates,
                            if (mode == ChartMode.TYPING) "Alternate keys"
                            else "Alternate spellings",
                            { state.alternates = it },
                        )
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                "Sections",
                                Modifier.weight(1f),
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.mutedForeground,
                            )
                            if (!state.isDefault(available)) {
                                Text(
                                    "Reset",
                                    Modifier.clip(MaterialTheme.shapes.small)
                                        .clickable(role = Role.Button) {
                                            state.reset(showAlternates)
                                        }
                                        .padding(horizontal = 6.dp, vertical = 2.dp),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.primary,
                                )
                            }
                        }
                        for (row in available.chunked(2)) {
                            Row(Modifier.fillMaxWidth()) {
                                for (part in row) {
                                    CheckRow(
                                        part.id in state.parts,
                                        part.label,
                                        { on ->
                                            state.parts =
                                                if (on) state.parts + part.id
                                                else state.parts - part.id
                                        },
                                        Modifier.weight(1f),
                                    )
                                }
                                if (row.size == 1) Box(Modifier.weight(1f))
                            }
                        }
                    }
                }
            }
            HorizontalDivider(color = colors.border)
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                val enabled = busy == null && chosen > 0
                OutlinedButton(onClick = onPreview, enabled = enabled) {
                    if (busy == Busy.PREVIEW) {
                        CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                    } else {
                        Icon(Icons.Outlined.Visibility, null, Modifier.size(18.dp))
                    }
                    Box(Modifier.width(6.dp))
                    Text("Preview")
                }
                Button(onClick = onDownload, enabled = enabled, modifier = Modifier.weight(1f)) {
                    Icon(Icons.Outlined.Download, null, Modifier.size(18.dp))
                    Box(Modifier.width(6.dp))
                    Text(if (state.format == ChartFormat.PDF) "Download PDF" else "Download image")
                }
            }
            if (chosen == 0) {
                Text(
                    "Choose at least one section.",
                    Modifier.padding(start = 16.dp, bottom = 12.dp),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.mutedForeground,
                )
            }
        }
    }
}

@Composable
private fun ChartPreviewDialog(preview: Preview, onClose: () -> Unit, onDownload: () -> Unit) {
    val colors = LocalLipiColors.current
    Dialog(
        onDismissRequest = onClose,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(
            Modifier.fillMaxSize().padding(horizontal = 10.dp, vertical = 24.dp),
            shape = RoundedCornerShape(14.dp),
            color = MaterialTheme.colorScheme.surface,
        ) {
            Column(Modifier.fillMaxSize()) {
                Row(
                    Modifier.fillMaxWidth()
                        .padding(start = 16.dp, end = 6.dp, top = 8.dp, bottom = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f)) {
                        Text("Preview", style = MaterialTheme.typography.titleMedium)
                        val pages = preview.bitmaps.size
                        Text(
                            preview.name +
                                if (preview.format == ChartFormat.PDF && pages > 1)
                                    " · $pages pages"
                                else "",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.mutedForeground,
                            maxLines = 1,
                        )
                    }
                    com.shubhattin.lipilekhika.ui.components.IconAction(
                        Icons.Outlined.Close,
                        "Close",
                        onClose,
                    )
                }
                HorizontalDivider(color = colors.border)
                Column(
                    Modifier.weight(1f)
                        .fillMaxWidth()
                        .background(colors.muted)
                        .verticalScroll(rememberScrollState())
                        .padding(10.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    preview.bitmaps.forEachIndexed { i, bitmap ->
                        Image(
                            bitmap.asImageBitmap(),
                            "Page ${i + 1} of the chart",
                            Modifier.fillMaxWidth().background(Color.White),
                            contentScale = ContentScale.FillWidth,
                        )
                    }
                }
                HorizontalDivider(color = colors.border)
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                ) {
                    OutlinedButton(onClick = onClose) { Text("Close") }
                    Button(onClick = onDownload, colors = ButtonDefaults.buttonColors()) {
                        Icon(Icons.Outlined.Download, null, Modifier.size(18.dp))
                        Box(Modifier.width(6.dp))
                        Text(
                            if (preview.format == ChartFormat.PDF) "Download PDF"
                            else "Download image"
                        )
                    }
                }
            }
        }
    }
}

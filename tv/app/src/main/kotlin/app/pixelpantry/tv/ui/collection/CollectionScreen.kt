package app.pixelpantry.tv.ui.collection

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.LocalBringIntoViewSpec
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.tv.material3.Card
import androidx.tv.material3.MaterialTheme
import androidx.tv.material3.Text
import app.pixelpantry.tv.R
import app.pixelpantry.tv.api.ItemSummary
import app.pixelpantry.tv.ui.collection.CollectionViewModel.FocusTarget
import app.pixelpantry.tv.ui.collection.CollectionViewModel.NavEvent
import app.pixelpantry.tv.ui.collection.CollectionViewModel.UiState
import app.pixelpantry.tv.ui.components.ActionMenu
import app.pixelpantry.tv.ui.components.ButtonSpec
import app.pixelpantry.tv.ui.components.CardStyle
import app.pixelpantry.tv.ui.components.ConfirmDialog
import app.pixelpantry.tv.ui.components.ErrorScreen
import app.pixelpantry.tv.ui.components.FocusableButton
import app.pixelpantry.tv.ui.components.LoadingScreen
import app.pixelpantry.tv.ui.components.MenuItem
import app.pixelpantry.tv.ui.components.RemoteImage
import app.pixelpantry.tv.ui.components.UnreachableScreen
import app.pixelpantry.tv.ui.components.menuKey
import app.pixelpantry.tv.ui.show.Backdrop
import app.pixelpantry.tv.ui.show.MinimalBringIntoViewSpec
import app.pixelpantry.tv.ui.show.watched
import app.pixelpantry.tv.util.formatRuntime
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.launch

private const val SEP = " · "
private val SideMargin = 48.dp
private val PosterWidth = 180.dp
private val FilmPosterWidth = 64.dp

/** The page of one collection (sits inside the app shell): the main button has focus when it opens. */
@Composable
fun CollectionScreen(vm: CollectionViewModel, onNavigate: (NavEvent) -> Unit, onChangeServer: () -> Unit) {
    val state by vm.state.collectAsStateWithLifecycle()
    LaunchedEffect(vm) { vm.navEvents.collect(onNavigate) }
    // Refresh when shown again (back from the player or a film page) so progress and the main button are current.
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { vm.onResume() }

    when (val s = state) {
        UiState.Loading -> LoadingScreen(stringResource(R.string.loading))
        is UiState.Error -> ErrorScreen(
            title = stringResource(R.string.show_error_title),
            detail = s.message,
            primary = ButtonSpec(stringResource(R.string.show_retry), vm::load),
        )
        is UiState.Unreachable -> UnreachableScreen(s.baseUrl, s.pairingRequired, onRetry = vm::retry, onChangeServer = onChangeServer)
        is UiState.Loaded -> LoadedPage(s, vm)
    }
}

@Composable
private fun LoadedPage(state: UiState.Loaded, vm: CollectionViewModel) {
    var menu by remember { mutableStateOf<ItemSummary?>(null) }
    var confirmDelete by remember { mutableStateOf<ItemSummary?>(null) }

    Page(state, onPrimary = vm::primaryAction, onFilm = vm::open, onFilmMenu = { menu = it }, refocus = vm.refocus)

    menu?.let { film ->
        val watched = film.watched()
        ActionMenu(
            items = listOf(
                MenuItem(stringResource(if (watched) R.string.menu_mark_unwatched else R.string.menu_mark_watched)) {
                    vm.markWatched(film, !watched)
                },
                MenuItem(stringResource(R.string.menu_play_from_start)) { vm.playFromStart(film) },
                MenuItem(stringResource(R.string.menu_delete_from_pc)) { confirmDelete = film },
            ),
            onDismiss = { menu = null },
        )
    }
    confirmDelete?.let { film ->
        ConfirmDialog(
            title = stringResource(R.string.delete_title, film.title),
            body = pluralStringResource(R.plurals.delete_body, 1, 1),
            confirmLabel = stringResource(R.string.dialog_delete),
            onConfirm = { confirmDelete = null; vm.deleteFromPc(film) },
            onCancel = { confirmDelete = null },
        )
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun Page(
    state: UiState.Loaded,
    onPrimary: () -> Unit,
    onFilm: (ItemSummary) -> Unit,
    onFilmMenu: (ItemSummary) -> Unit,
    refocus: Flow<FocusTarget>,
) {
    val collection = state.detail.collection
    val primaryFocus = remember { FocusRequester() }
    val filmFocus = remember { mutableMapOf<Int, FocusRequester>() }
    val scroll = rememberScrollState()
    val scope = rememberCoroutineScope()
    // As on the show page: coming back from the player focus must be put on the main button again.
    var shownBefore by rememberSaveable { mutableStateOf(false) }
    var resumedHere by remember { mutableStateOf(false) }

    BoxWithConstraints(Modifier.fillMaxSize()) {
        val backdropHeight = maxHeight * 0.45f
        CompositionLocalProvider(LocalBringIntoViewSpec provides MinimalBringIntoViewSpec) {
            Column(Modifier.fillMaxSize().verticalScroll(scroll).padding(bottom = 32.dp)) {
                Box(Modifier.fillMaxWidth().onFocusChanged { if (it.hasFocus) scope.launch { scroll.animateScrollTo(0) } }) {
                    Backdrop(collection.backdrop, Modifier.fillMaxWidth().height(backdropHeight))
                    Row(
                        Modifier.padding(start = SideMargin, end = SideMargin, top = 40.dp),
                        horizontalArrangement = Arrangement.spacedBy(32.dp),
                        verticalAlignment = Alignment.Bottom,
                    ) {
                        RemoteImage(
                            path = collection.poster,
                            fallbackText = collection.title,
                            modifier = Modifier.width(PosterWidth).aspectRatio(2f / 3f).clip(RoundedCornerShape(8.dp)),
                        )
                        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            Text(
                                text = collection.title,
                                style = MaterialTheme.typography.displaySmall,
                                color = MaterialTheme.colorScheme.onBackground,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                            val meta = listOfNotNull(
                                pluralStringResource(R.plurals.collection_films, collection.filmCount, collection.filmCount),
                                if (collection.unwatchedCount > 0) stringResource(R.string.collection_unwatched, collection.unwatchedCount) else null,
                            ).joinToString(SEP)
                            Text(meta, style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
                            FocusableButton(state.primaryLabel, onPrimary, Modifier.padding(top = 8.dp), focusRequester = primaryFocus)
                        }
                    }
                }
                // Focus in the films shows them whole (bottom of the page).
                Column(
                    Modifier
                        .padding(start = SideMargin, end = SideMargin, top = 24.dp)
                        .onFocusChanged { if (it.hasFocus) scope.launch { scroll.animateScrollTo(scroll.maxValue) } },
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    state.detail.films.forEach { film ->
                        key(film.id) {
                            FilmRow(
                                film, onClick = { onFilm(film) }, onLongClick = { onFilmMenu(film) },
                                focusRequester = filmFocus.getOrPut(film.id) { FocusRequester() },
                            )
                        }
                    }
                }
            }
        }
    }
    LaunchedEffect(Unit) { runCatching { primaryFocus.requestFocus() } }
    // A delete took the focused row away: once the reloaded list is composed, focus the row that took its place
    // (otherwise focus falls out of the page, to the sidebar).
    var refocusTo by remember { mutableStateOf<Pair<Int, FocusTarget>?>(null) }
    LaunchedEffect(refocus) { refocus.collect { target -> refocusTo = (refocusTo?.first ?: 0) + 1 to target } }
    LaunchedEffect(refocusTo) {
        val target = refocusTo?.second ?: return@LaunchedEffect
        val requester = (target as? FocusTarget.Film)?.let { filmFocus[it.id] } ?: primaryFocus
        runCatching { requester.requestFocus() }
    }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) {
        if (shownBefore && !resumedHere) runCatching { primaryFocus.requestFocus() }
        resumedHere = true
        shownBefore = true
    }
}

/** A film of the collection: poster, title, `year · runtime`, and a ✓ when watched or a progress bar when started. */
@Composable
private fun FilmRow(film: ItemSummary, onClick: () -> Unit, onLongClick: () -> Unit, focusRequester: FocusRequester) {
    val progress = film.progress?.takeIf { !it.watched && it.duration > 0 && it.position > 0 }
    Card(
        onClick = onClick,
        onLongClick = onLongClick,
        modifier = Modifier.fillMaxWidth().focusRequester(focusRequester).menuKey(onLongClick),
        shape = CardStyle.shape,
        scale = CardStyle.scale,
        border = CardStyle.border,
        colors = CardStyle.colors,
    ) {
        Row(Modifier.padding(12.dp), horizontalArrangement = Arrangement.spacedBy(20.dp), verticalAlignment = Alignment.CenterVertically) {
            RemoteImage(
                path = film.poster,
                fallbackText = film.title,
                modifier = Modifier.width(FilmPosterWidth).aspectRatio(2f / 3f).clip(RoundedCornerShape(4.dp)),
            )
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(
                    text = film.title,
                    style = MaterialTheme.typography.titleMedium,
                    color = MaterialTheme.colorScheme.onSurface,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                val meta = listOfNotNull(film.year?.toString(), film.runtime?.let { formatRuntime(it * 60) }).joinToString(SEP)
                if (meta.isNotEmpty()) {
                    Text(meta, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
                }
                if (progress != null) {
                    val fraction = (progress.position / progress.duration).toFloat().coerceIn(0f, 1f)
                    Box(Modifier.width(240.dp).height(4.dp).background(Color.White.copy(alpha = 0.25f))) {
                        Box(Modifier.fillMaxWidth(fraction).height(4.dp).background(MaterialTheme.colorScheme.primary))
                    }
                }
            }
            if (film.watched()) {
                Box(
                    Modifier.size(28.dp).background(MaterialTheme.colorScheme.primary, CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    Text("✓", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onPrimary)
                }
            }
        }
    }
}

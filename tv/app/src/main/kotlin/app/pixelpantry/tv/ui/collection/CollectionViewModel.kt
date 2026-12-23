package app.pixelpantry.tv.ui.collection

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import app.pixelpantry.tv.api.ApiClient
import app.pixelpantry.tv.api.ApiException
import app.pixelpantry.tv.api.CollectionDetail
import app.pixelpantry.tv.api.ItemSummary
import app.pixelpantry.tv.ui.components.Toaster
import app.pixelpantry.tv.ui.components.blocksPage
import app.pixelpantry.tv.ui.components.isUnauthorized
import app.pixelpantry.tv.ui.show.inProgress
import app.pixelpantry.tv.ui.show.watched
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/**
 * The page of one movie collection ([id] in [category]): its films, oldest first, and a main button that plays
 * the first film not watched (or resumes it), or the first film from the start when all are watched. Every write
 * reloads the page. A reload that fails keeps the page and toasts [Strings.couldNotRefresh]; a reload that
 * answers 404 means fewer than two films are left, so the page goes back. Only a failed first load shows an error.
 */
class CollectionViewModel(
    private val api: ApiClient,
    private val category: String,
    private val id: Int,
    private val toaster: Toaster,
    private val strings: Strings,
    /** Resolves the server once more (see `AppContainer.reconnect`); run by [retry]. */
    private val reconnect: suspend () -> Unit,
) : ViewModel() {

    /** Button and toast texts; supplied from string resources. */
    class Strings(
        val play: (film: String) -> String,
        val resume: (film: String) -> String,
        val movedToRecycleBin: String,
        val couldNotRefresh: String,
    )

    sealed interface UiState {
        data object Loading : UiState
        data class Error(val message: String) : UiState
        /** The first load got no answer from [baseUrl]. */
        data class Unreachable(val baseUrl: String, val pairingRequired: Boolean = false) : UiState
        data class Loaded(val detail: CollectionDetail, val primaryLabel: String) : UiState
    }

    sealed class NavEvent {
        data class Player(val itemId: Int, val fromStart: Boolean) : NavEvent()
        data class Movie(val itemId: Int) : NavEvent()
        data object Back : NavEvent()
    }

    private val _state = MutableStateFlow<UiState>(UiState.Loading)
    val state: StateFlow<UiState> = _state.asStateFlow()

    private val _navEvents = MutableSharedFlow<NavEvent>(extraBufferCapacity = 8)
    val navEvents: SharedFlow<NavEvent> = _navEvents.asSharedFlow()

    private var loadJob: Job? = null
    private var resumedBefore = false

    init {
        load()
    }

    /** Fetches the page. Shows [UiState.Loading] unless a page is already on screen (then refreshes in place). */
    fun load() {
        loadJob?.cancel()
        if (_state.value !is UiState.Loaded) _state.value = UiState.Loading
        loadJob = viewModelScope.launch { fetch() }
    }

    /** Unreachable / error screen's Retry: resolves the server once more, then loads. */
    fun retry() {
        loadJob?.cancel()
        _state.value = UiState.Loading
        loadJob = viewModelScope.launch {
            reconnect()
            fetch()
        }
    }

    /** Called each time the page is resumed. The first resume is the initial load; later ones refresh. */
    fun onResume() {
        if (resumedBefore) load() else resumedBefore = true
    }

    private suspend fun fetch() {
        // Restored after process death before any server was resolved: resolve first.
        if (api.baseUrl.isBlank()) reconnect()
        try {
            val detail = api.collection(category, id)
            _state.value = UiState.Loaded(detail, primaryLabel(detail))
        } catch (e: ApiException) {
            when {
                // Fewer than two films are left: the collection is gone, its remaining film is a film card again.
                e.status == 404 -> _navEvents.emit(NavEvent.Back)
                _state.value is UiState.Loaded -> toaster.show(strings.couldNotRefresh)
                e.blocksPage() -> _state.value = UiState.Unreachable(api.baseUrl, pairingRequired = e.isUnauthorized())
                else -> _state.value = UiState.Error(e.message.orEmpty())
            }
        }
    }

    /** Resumes the in-progress film, plays the first unwatched one, or the first film from the start when all are watched. */
    fun primaryAction() {
        val s = _state.value as? UiState.Loaded ?: return
        val allWatched = allWatched(s.detail)
        val target = if (allWatched) s.detail.films.first() else s.detail.resume
        _navEvents.tryEmit(NavEvent.Player(target.id, fromStart = allWatched))
    }

    fun open(film: ItemSummary) {
        _navEvents.tryEmit(NavEvent.Movie(film.id))
    }

    fun playFromStart(film: ItemSummary) {
        _navEvents.tryEmit(NavEvent.Player(film.id, fromStart = true))
    }

    fun markWatched(film: ItemSummary, watched: Boolean) = write { api.setWatched(film.id, watched) }

    /** Moves the film's file to the PC's Recycle Bin, then reloads (a collection left with one film goes back). */
    fun deleteFromPc(film: ItemSummary) = write {
        api.deleteMovie(film.id)
        toaster.show(strings.movedToRecycleBin)
    }

    private fun write(call: suspend () -> Unit) {
        viewModelScope.launch {
            try {
                call()
                load()
            } catch (e: ApiException) {
                toaster.show(e.message.orEmpty())
            }
        }
    }

    private fun allWatched(detail: CollectionDetail) = detail.films.isNotEmpty() && detail.films.all { it.watched() }

    private fun primaryLabel(detail: CollectionDetail): String = when {
        allWatched(detail) -> strings.play(detail.films.first().title)
        detail.resume.inProgress() -> strings.resume(detail.resume.title)
        else -> strings.play(detail.resume.title)
    }

    class Factory(
        private val api: ApiClient,
        private val category: String,
        private val id: Int,
        private val toaster: Toaster,
        private val strings: Strings,
        private val reconnect: suspend () -> Unit,
    ) : ViewModelProvider.Factory {
        @Suppress("UNCHECKED_CAST")
        override fun <T : ViewModel> create(modelClass: Class<T>): T =
            CollectionViewModel(api, category, id, toaster, strings, reconnect) as T
    }
}

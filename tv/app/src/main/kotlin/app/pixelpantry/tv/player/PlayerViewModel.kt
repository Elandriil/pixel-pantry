package app.pixelpantry.tv.player

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import android.net.Uri
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import app.pixelpantry.tv.api.ApiClient
import app.pixelpantry.tv.api.ApiException
import app.pixelpantry.tv.api.ItemDetail
import app.pixelpantry.tv.api.OsResult
import app.pixelpantry.tv.api.SubtitleTrack
import app.pixelpantry.tv.api.Track
import app.pixelpantry.tv.player.SubtitlePlan.OFF
import app.pixelpantry.tv.player.ProgressReporter.Reason
import app.pixelpantry.tv.settings.SettingsRepo
import app.pixelpantry.tv.ui.components.Toaster
import app.pixelpantry.tv.ui.components.blocksPage
import app.pixelpantry.tv.ui.components.isUnauthorized
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * Plays one item: loads its detail, starts the player at the saved position (0 when [fromStart] or watched),
 * follows the player every [TICK_MS] for the overlay, progress reports and the paused keep-alive, and turns player
 * failures into a readable error. The player itself sits behind [PlayerPort]; this class has no Android dependencies.
 */
class PlayerViewModel(
    private val api: ApiClient,
    /** Skip amounts; refreshed from the server when the player opens. */
    private val settingsRepo: SettingsRepo,
    private val reporter: ProgressReporter,
    /** Pings the server while the player is paused on screen (no progress reports go out then). */
    private val keepAlive: PausedKeepAlive,
    private val toaster: Toaster,
    private val strings: Strings,
    private val itemId: Int,
    private val fromStart: Boolean,
    private val port: PlayerPort,
    /** Outlives this view model: the STOP report is sent from here so leaving never waits for the server. */
    private val exitScope: CoroutineScope,
    /** Resolves the server once more (see `AppContainer.reconnect`); run by [retry]. */
    private val reconnect: suspend () -> Unit = {},
) : ViewModel() {

    /** Texts from string resources. */
    class Strings(
        val playbackFailed: String,
        val subtitlesOff: String,
        val audioDefault: String,
        /** Toasts after a switch; the argument is [episodeLabel], e.g. `2. Half Loop`. */
        val nextEpisode: (String) -> String,
        val previousEpisode: (String) -> String,
        val noNextEpisode: String,
        val noPreviousEpisode: String,
        /** Sub delay pressed with an embedded track or none. */
        val delaySidecarOnly: String,
        /** A sidecar file failed to load; playback went on without it. */
        val sidecarFailed: String,
        /** Saving the track choice failed; the argument is the server's message. */
        val saveChoiceFailed: (String) -> String,
        /** The chosen (or stored) audio track cannot be decoded here; the player's own choice stays. */
        val audioUnsupported: String,
        /** A chosen subtitle file showed nothing for a while where it has timestamps (likely unparsable). */
        val noCuesInFile: String,
    )

    /** The panel open over the playing video. */
    enum class PlayerMenu { Subtitles, Audio }

    /** The subtitle menu's OpenSubtitles search. */
    sealed interface OnlineState {
        data object Idle : OnlineState
        data object Searching : OnlineState

        /** [applied]: the label of the subtitle just downloaded and shown; [downloading] while one downloads. */
        data class Results(val results: List<OsResult>, val applied: String? = null, val downloading: Boolean = false) : OnlineState

        /** The server's message, e.g. `OpenSubtitles not configured`. */
        data class Error(val message: String) : OnlineState
    }

    sealed interface UiState {
        data object Loading : UiState

        /** [fileName] is null when the item itself could not be loaded. */
        data class Error(val title: String, val detail: String, val fileName: String?) : UiState

        /** The item could not be loaded because [baseUrl] did not answer at all: Retry / Change server. */
        data class Unreachable(val baseUrl: String, val pairingRequired: Boolean = false) : UiState

        data class Playing(
            val detail: ItemDetail,
            val positionMs: Long,
            /** Null until the player knows it. */
            val durationMs: Long?,
            val paused: Boolean,
            val overlayVisible: Boolean,
            val buffering: Boolean,
            val audioLabel: String,
            val subtitleLabel: String,
            val subDelayMs: Int,
            /** A subtitle id or [SubtitlePlan.OFF]. */
            val subtitleChoice: String = OFF,
            /** `audio:<index>`; null without audio tracks. */
            val audioChoice: String? = null,
            val menu: PlayerMenu? = null,
            val online: OnlineState = OnlineState.Idle,
            /** The item played to its end (the player shows its last frame); cleared by a replay or a seek back. */
            val ended: Boolean = false,
            /** Seconds until the next episode autoplays; null when no countdown runs. */
            val countdownSeconds: Int? = null,
        ) : UiState {
            val remainingMs: Long? get() = durationMs?.let { (it - positionMs).coerceAtLeast(0) }
        }
    }

    private val _state = MutableStateFlow<UiState>(UiState.Loading)
    val state: StateFlow<UiState> = _state.asStateFlow()

    /**
     * Set once the user asked to leave. A state, not an event: the screen leaves when it can (its entry may not
     * be resumed yet, e.g. BACK during the enter transition), so the request cannot be lost.
     */
    private val _exitRequested = MutableStateFlow(false)
    val exitRequested: StateFlow<Boolean> = _exitRequested.asStateFlow()

    /** The end-of-episode countdown runs; BACK cancels it (see [PlayerKeys]). */
    private val _countdownActive = MutableStateFlow(false)
    val countdownActive: StateFlow<Boolean> = _countdownActive.asStateFlow()

    /** The player the screen renders (null in tests). */
    val exoPlayer get() = port.exoPlayer

    private var detail: ItemDetail? = null
    private var loadJob: Job? = null
    private var tickerJob: Job? = null
    private var hideJob: Job? = null
    private var reportJob: Job? = null
    private var keepAliveJob: Job? = null
    private var exiting = false

    private val countdown = AutoplayCountdown()

    /** Ticks [countdown] once a second; cancelled with it, so a stale tick can never start the next episode. */
    private var countdownJob: Job? = null

    /** The current item played to its end and its STOP report went out ([endReport]); cleared by replay or seek. */
    private var ended = false
    private var endReport: Job? = null

    /** The item playing now; after a next/previous switch it is no longer the route's [itemId]. */
    var currentItemId = itemId
        private set

    /** A next/previous switch is in flight; further presses are ignored until it ends (Review Focus 5). */
    private var isSwitching = false

    /** The app went to the background during a switch or the load: the item it loads is not played. */
    private var holdNextStart = false

    /** The host (activity) is stopped: the app is in the background. */
    private var hostStopped = false

    /**
     * The player was stopped (decoders released) while in the background; [onHostStarted] prepares the item again
     * at [resumeAtMs], paused.
     */
    private var stoppedInBackground = false
    private var resumeAtMs = 0L

    /** The subtitle plan the prepared MediaItem was built from (its sidecar URIs, the chosen one). */
    var currentPlan: SubtitlePlan.Plan? = null
        private set

    /** The current item's subtitle tracks; refreshed after an online download. */
    val subtitleTracks: List<SubtitleTrack> get() = detail?.subtitles.orEmpty()

    /**
     * Track choices to apply once the player knows the prepared item's tracks (they are known only after
     * prepare); [PLAYER_DEFAULT] asks for the embedded track the file flags as default.
     */
    private var pendingText: String? = null
    private var pendingAudio: String? = null

    /**
     * An audio override (the stored or the user's choice) is in effect for the current item. Without one the
     * player's own selection stands and the audio label follows it.
     */
    private var audioOverridden = false
    private var searchJob: Job? = null

    /**
     * An OpenSubtitles download; outlives the menu (it applies even after BACK) and blocks a second one. A switch
     * to another item cancels it.
     */
    private var downloadJob: Job? = null

    /** Watches the chosen sidecar for showing nothing ([NoCueWatch]); null for other choices. */
    private var cueWatch: NoCueWatch? = null
    private var cueWatchJob: Job? = null

    /** The re-prepare for a sub delay change, [SUB_DELAY_DEBOUNCE_MS] after the last press. */
    private var delayJob: Job? = null
    private var persistJob: Job? = null

    private val listener = object : PlayerListener {
        /** Pauses the player makes itself (audio focus lost, headphones out) show and report like the user's. */
        override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
            val s = _state.value as? UiState.Playing ?: return
            if (s.paused == !playWhenReady) return
            updatePlaying { it.copy(paused = !playWhenReady) }
            if (!playWhenReady) {
                hideJob?.cancel()
                updatePlaying { it.copy(overlayVisible = true) }
                if (reason != Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST && !exiting) flush(Reason.PAUSE)
            }
        }

        override fun onPlaybackStateChanged(state: Int) {
            updatePlaying { it.copy(buffering = state == Player.STATE_BUFFERING) }
            if (state == Player.STATE_ENDED) onEnded()
        }

        override fun onPlayerError(message: String) = fail(message)

        override fun onTracksChanged() = applyPendingTracks()

        override fun onSidecarFailed(uri: String) = dropSidecar(uri)

        override fun onCues(hasText: Boolean) {
            if (hasText) cueWatch?.onCue()
        }
    }

    init {
        port.addListener(listener)
        load()
        // Skip amounts changed on the server (admin page) apply from the next playback; the cache covers offline.
        viewModelScope.launch {
            try {
                settingsRepo.refresh()
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Keep the cached settings.
            }
        }
    }

    private fun load(beforeFetch: suspend () -> Unit = {}) {
        loadJob = viewModelScope.launch {
            beforeFetch()
            // Restored after process death before any server was resolved: resolve first.
            if (api.baseUrl.isBlank()) reconnect()
            val d = try {
                api.item(itemId)
            } catch (e: ApiException) {
                if (exiting) return@launch
                _state.value = if (e.blocksPage()) {
                    UiState.Unreachable(api.baseUrl, pairingRequired = e.isUnauthorized())
                } else {
                    UiState.Error(strings.playbackFailed, e.message.orEmpty(), fileName = null)
                }
                return@launch
            }
            if (exiting) return@launch
            reporter.start(itemId)
            startPlayback(d, fromStart)
        }
    }

    /**
     * The Unreachable screen's Retry: resolves the server once more, then loads the item again (a real playback
     * error keeps its Back-only screen and is not retried).
     */
    fun retry() {
        if (exiting || _state.value !is UiState.Unreachable) return
        loadJob?.cancel()
        _state.value = UiState.Loading
        load(beforeFetch = reconnect)
    }

    /** Prepares [d] and plays it from its saved position (0 when [fromStart] or watched), overlay hidden. */
    private fun startPlayback(d: ItemDetail, fromStart: Boolean) {
        currentItemId = d.item.id
        detail = d
        // A new item never inherits the last one's end or countdown (Review Focus 2).
        stopCountdown()
        countdown.reset()
        ended = false
        endReport = null
        searchJob?.cancel()
        downloadJob?.cancel() // a download for the previous item must not block or touch this one
        delayJob?.cancel()
        // The stored choices are restored when they still name a track; the delay starts at 0 for every item.
        val plan = SubtitlePlan.build(d, api::resolve, d.subtitleChoice, shiftMs = 0)
        currentPlan = plan
        val subtitle = plan.subtitleChoice
        // Nothing stored (or stale) and no default known from the server: the file's own default flag decides.
        pendingText = if (subtitle == OFF && d.subtitleChoice != OFF) PLAYER_DEFAULT else subtitle
        // Only a stored choice overrides the player's audio selection (I1).
        pendingAudio = plan.storedAudioChoice
        audioOverridden = false
        val progress = d.item.progress
        val startMs = if (fromStart || progress == null || progress.watched) 0L else (progress.position * 1000).toLong()
        val hold = holdNextStart
        holdNextStart = false
        stoppedInBackground = false
        if (hold && hostStopped) {
            // Loaded in the background: nothing is prepared until the app is back (onHostStarted).
            stoppedInBackground = true
            resumeAtMs = startMs
        } else {
            port.prepare(mediaItem(d, plan))
            port.seekTo(startMs)
            if (!hold) port.play()
        }
        hideJob?.cancel()
        _state.value = UiState.Playing(
            detail = d,
            positionMs = startMs,
            durationMs = port.durationMs,
            paused = hold,
            overlayVisible = hold,
            buffering = port.playbackState == Player.STATE_BUFFERING,
            audioLabel = audioLabel(d, plan.audioChoice),
            subtitleLabel = subtitleLabel(d, subtitle),
            subDelayMs = 0,
            subtitleChoice = subtitle,
            audioChoice = plan.audioChoice,
        )
        watchCues(subtitle)
        startTicker()
    }

    /** The item's stream with every sidecar of [plan]; the chosen one is flagged default. */
    private fun mediaItem(d: ItemDetail, plan: SubtitlePlan.Plan): MediaItem =
        MediaItem.Builder()
            .setUri(api.resolve(d.streamUrl))
            .setMediaId(d.item.id.toString())
            .setSubtitleConfigurations(
                plan.subtitleConfigs.map { c ->
                    MediaItem.SubtitleConfiguration.Builder(Uri.parse(c.uri))
                        .setMimeType(c.mimeType)
                        .setLabel(c.label)
                        .setLanguage(c.language)
                        .setId(c.id)
                        .setSelectionFlags(if (c.selected) C.SELECTION_FLAG_DEFAULT else 0)
                        .build()
                },
            )
            .build()

    /** Applies [pendingText] / [pendingAudio] once the player knows the tracks; each is applied once. */
    private fun applyPendingTracks() {
        val d = detail ?: return
        if (!port.tracksKnown || _state.value !is UiState.Playing) return
        pendingText?.let { wanted ->
            pendingText = null
            val id = if (wanted == PLAYER_DEFAULT) SubtitlePlan.defaultEmbeddedId(d, port.textTracks) ?: OFF else wanted
            if (wanted == PLAYER_DEFAULT) updatePlaying { it.copy(subtitleChoice = id, subtitleLabel = subtitleLabel(d, id)) }
            if (id == OFF) {
                port.setTextTrack(null)
            } else {
                // A sidecar missing from the player's groups keeps its default flag as the selection.
                SubtitlePlan.textGroup(id, d, port.textTracks)?.let(port::setTextTrack)
            }
        }
        pendingAudio?.let { wanted ->
            pendingAudio = null
            applyAudio(d, wanted)
        }
        if (!audioOverridden) followPlayerAudio(d)
    }

    /**
     * Overrides the audio selection with `audio:<index>` [wanted] when it names a track the device supports;
     * an unsupported one only toasts (the player's choice stays).
     */
    private fun applyAudio(d: ItemDetail, wanted: String) {
        val group = SubtitlePlan.audioGroup(wanted, d, port.audioTracks) ?: return
        val track = port.audioTracks.firstOrNull { it.groupIndex == group } ?: return
        if (!track.supported) {
            audioOverridden = false
            toaster.show(strings.audioUnsupported)
            return
        }
        port.setAudioTrack(group)
        audioOverridden = true
        updatePlaying { it.copy(audioChoice = wanted, audioLabel = audioLabel(d, wanted)) }
    }

    /** Without an override, the audio choice shown (label, the menu's tick) is the track the player selected. */
    private fun followPlayerAudio(d: ItemDetail) {
        val selected = SubtitlePlan.selectedAudioId(d, port.audioTracks) ?: return
        updatePlaying { if (it.audioChoice == selected) it else it.copy(audioChoice = selected, audioLabel = audioLabel(d, selected)) }
    }

    /**
     * Shows subtitle [id] (or [SubtitlePlan.OFF]) and saves the choice for the next play. An embedded track, off,
     * or a sidecar the prepared item already carries unshifted only changes the track selection; a sidecar it
     * does not carry (just downloaded) or one to shift re-prepares the item at the current position (same
     * progress session, still playing if it was). Choosing another track resets the delay.
     */
    fun selectSubtitle(id: String) {
        val s = _state.value as? UiState.Playing ?: return
        val d = detail ?: return
        if (isSwitching || exiting) return
        if (id != OFF && d.subtitles.none { it.id == id }) return
        delayJob?.cancel()
        val delay = if (id == s.subtitleChoice) s.subDelayMs else 0
        updatePlaying { it.copy(subtitleChoice = id, subtitleLabel = subtitleLabel(d, id), subDelayMs = delay) }
        if (id != s.subtitleChoice) watchCues(id)
        if (SubtitlePlan.isSidecar(id) && !loadedUnshifted(d, id, delay)) {
            reprepare(d, id, delay)
        } else {
            // The prepared item carries it as is: selecting its text group is enough (I5).
            if (SubtitlePlan.isSidecar(id)) markSelectedInPlan(id)
            pendingText = id
            applyPendingTracks()
        }
        persistChoice()
    }

    /** The prepared item carries sidecar [id] without a shift, and none is wanted ([delay] 0). */
    private fun loadedUnshifted(d: ItemDetail, id: String, delay: Int): Boolean {
        if (delay != 0) return false
        val url = d.subtitles.firstOrNull { it.id == id }?.url ?: return false
        val config = currentPlan?.subtitleConfigs?.firstOrNull { it.id == id } ?: return false
        return config.uri == api.resolve(url)
    }

    /** Records [id] as the chosen sidecar in [currentPlan]; its URIs (the prepared item's) stay as they are. */
    private fun markSelectedInPlan(id: String) {
        val plan = currentPlan ?: return
        val configs = plan.subtitleConfigs.map { it.copy(selected = it.id == id) }
        currentPlan = plan.copy(
            subtitleConfigs = configs,
            selectedEmbeddedIndex = null,
            selectedSidecarUri = configs.firstOrNull { it.selected }?.uri,
        )
    }

    /**
     * Starts watching the chosen subtitle (when it is a sidecar) for showing nothing: its file's timestamps give
     * the range where cues must appear. Another choice (or a failed fetch of the file) watches nothing.
     */
    private fun watchCues(choice: String) {
        cueWatchJob?.cancel()
        cueWatch = null
        val d = detail ?: return
        if (!SubtitlePlan.isSidecar(choice)) return
        val url = d.subtitles.firstOrNull { it.id == choice }?.url ?: return
        val itemId = currentItemId
        cueWatchJob = viewModelScope.launch {
            val text = try {
                api.text(url)
            } catch (e: ApiException) {
                return@launch
            }
            val now = _state.value as? UiState.Playing ?: return@launch
            if (currentItemId != itemId || now.subtitleChoice != choice) return@launch
            cueWatch = NoCueWatch(NoCueWatch.rangeOf(text))
        }
    }

    private fun checkCues(positionMs: Long) {
        val watch = cueWatch ?: return
        val s = _state.value as? UiState.Playing ?: return
        // The file's own time: a sub delay shows cue t at t + delay.
        if (watch.onTick(positionMs - s.subDelayMs, port.isPlaying, TICK_MS)) toaster.show(strings.noCuesInFile)
    }

    /** Plays audio track `audio:<index>` and saves the choice. */
    fun selectAudio(id: String) {
        val d = detail ?: return
        if (_state.value !is UiState.Playing || isSwitching || exiting) return
        if (d.audio.none { "audio:${it.index}" == id }) return
        val group = SubtitlePlan.audioGroup(id, d, port.audioTracks)
        if (port.audioTracks.firstOrNull { it.groupIndex == group }?.supported == false) {
            toaster.show(strings.audioUnsupported)
            return
        }
        updatePlaying { it.copy(audioChoice = id, audioLabel = audioLabel(d, id)) }
        // Taken as an override from now on, also before the tracks are known (applied with them).
        audioOverridden = true
        pendingAudio = id
        applyPendingTracks()
        persistChoice(audio = true)
    }

    /**
     * Sub delay − / +: re-times the chosen sidecar by [deltaMs] (the server shifts the file, `?shift=`); a no-op
     * with a toast for embedded tracks or none. The label follows each press
     * at once; the item re-prepares [SUB_DELAY_DEBOUNCE_MS] after the last one, so quick presses re-prepare
     * once. Resets with every item.
     */
    fun adjustSubDelay(deltaMs: Int) {
        val s = _state.value as? UiState.Playing ?: return
        if (isSwitching || exiting) return
        if (!SubtitlePlan.isSidecar(s.subtitleChoice)) {
            toaster.show(strings.delaySidecarOnly)
            showOverlay()
            return
        }
        showOverlay()
        if (deltaMs == 0) return
        updatePlaying { it.copy(subDelayMs = it.subDelayMs + deltaMs) }
        delayJob?.cancel()
        delayJob = viewModelScope.launch {
            delay(SUB_DELAY_DEBOUNCE_MS)
            val now = _state.value as? UiState.Playing ?: return@launch
            val d = detail ?: return@launch
            if (isSwitching || exiting || !SubtitlePlan.isSidecar(now.subtitleChoice)) return@launch
            reprepare(d, now.subtitleChoice, now.subDelayMs)
        }
    }

    /**
     * Sidecar [uri] failed to load (deleted after the scan, a failed shift, a malformed download): playback goes
     * on; that sidecar leaves the item's tracks and the MediaItem (re-prepared where playback is). Its choice
     * falls back to off; another chosen track stays.
     */
    private fun dropSidecar(uri: String) {
        val s = _state.value as? UiState.Playing ?: return
        val d = detail ?: return
        if (isSwitching || exiting) return
        val failed = currentPlan?.subtitleConfigs?.firstOrNull { it.uri == uri } ?: return
        val remaining = d.copy(subtitles = d.subtitles.filter { it.id != failed.id })
        detail = remaining
        val choice = if (s.subtitleChoice == failed.id) OFF else s.subtitleChoice
        val delay = if (choice == s.subtitleChoice) s.subDelayMs else 0
        delayJob?.cancel()
        updatePlaying {
            it.copy(detail = remaining, subtitleChoice = choice, subtitleLabel = subtitleLabel(remaining, choice), subDelayMs = delay)
        }
        if (choice != s.subtitleChoice) watchCues(choice)
        reprepare(remaining, choice, delay)
        toaster.show(strings.sidecarFailed)
    }

    /**
     * Rebuilds the MediaItem for subtitle [choice] (the chosen sidecar shifted by [shiftMs]) and prepares it where
     * playback is now.
     */
    private fun reprepare(d: ItemDetail, choice: String, shiftMs: Int) {
        val s = _state.value as? UiState.Playing ?: return
        val plan = SubtitlePlan.build(d, api::resolve, choice, shiftMs)
        currentPlan = plan
        pendingText = plan.subtitleChoice
        // The re-prepared item gets the override back only when there is one; else the player picks again.
        pendingAudio = if (audioOverridden) s.audioChoice else null
        port.prepare(mediaItem(d, plan), startPositionMs = port.currentPositionMs)
        if (!s.paused) port.play()
    }

    /**
     * Saves the choice that was just picked for the current item: the subtitle, or with [audio] the audio track.
     * Only that one is sent: the server takes a subtitle pick on an episode for its whole show (and an audio
     * pick for the show's language), so a choice that merely happens to play must not look like a pick. A
     * failure only toasts (the choice still applies now). Saves run one after another, so quick picks reach the
     * server in order and the last one is what it keeps.
     */
    private fun persistChoice(audio: Boolean = false) {
        val s = _state.value as? UiState.Playing ?: return
        val itemId = currentItemId
        val previous = persistJob
        persistJob = viewModelScope.launch {
            previous?.join()
            try {
                if (audio) api.setTracks(itemId, subtitle = null, audio = s.audioChoice)
                else api.setTracks(itemId, subtitle = s.subtitleChoice, audio = null)
            } catch (e: ApiException) {
                toaster.show(strings.saveChoiceFailed(e.message.orEmpty()))
            }
        }
    }

    /** Opens the subtitle or audio menu; playback goes on and the overlay stays up while it is open. */
    fun openMenu(menu: PlayerMenu) {
        if (_state.value !is UiState.Playing || isSwitching) return
        // A menu open at the end of an episode must not have the next one switch in under it.
        if (_countdownActive.value) {
            countdown.cancel()
            stopCountdown()
        }
        hideJob?.cancel()
        searchJob?.cancel()
        updatePlaying { it.copy(menu = menu, online = OnlineState.Idle, overlayVisible = true) }
    }

    /** BACK in a menu: closes it; the overlay hides again after [OVERLAY_HIDE_MS]. */
    fun closeMenu() {
        searchJob?.cancel() // a download in flight goes on and applies
        updatePlaying { it.copy(menu = null, online = OnlineState.Idle) }
        showOverlay()
    }

    /** "Search online…": asks the server's OpenSubtitles search; its error message shows in the menu. */
    fun searchOnline() {
        if (_state.value !is UiState.Playing) return
        val itemId = currentItemId
        searchJob?.cancel()
        updatePlaying { it.copy(online = OnlineState.Searching) }
        searchJob = viewModelScope.launch {
            val next = try {
                OnlineState.Results(api.searchSubtitles(itemId).results)
            } catch (e: ApiException) {
                OnlineState.Error(e.message.orEmpty())
            }
            if (currentItemId == itemId) updatePlaying { it.copy(online = next) }
        }
    }

    /**
     * Downloads OpenSubtitles file [fileId] next to the video, refreshes the item's tracks and shows the new one at
     * once; the results stay up so another pick is one click away. Ignored while a download is in flight (each
     * one spends the OpenSubtitles quota); one in flight finishes and applies even if the menu was closed.
     */
    fun download(fileId: Long) {
        val s = _state.value as? UiState.Playing ?: return
        if (downloadJob?.isActive == true) return
        val results = (s.online as? OnlineState.Results)?.results.orEmpty()
        val itemId = currentItemId
        searchJob?.cancel()
        updatePlaying { it.copy(online = OnlineState.Results(results, applied = null, downloading = true)) }
        downloadJob = viewModelScope.launch {
            val track = try {
                api.downloadSubtitle(itemId, fileId)
            } catch (e: ApiException) {
                if (currentItemId != itemId) return@launch
                val message = e.message.orEmpty()
                if (_state.value.let { it is UiState.Playing && it.menu == PlayerMenu.Subtitles }) {
                    updatePlaying { it.copy(online = OnlineState.Error(message)) }
                } else {
                    toaster.show(message)
                }
                return@launch
            }
            val tracks = try {
                api.subtitles(itemId).tracks
            } catch (e: ApiException) {
                null
            }
            val d = detail ?: return@launch
            if (currentItemId != itemId) return@launch
            val list = (tracks ?: d.subtitles).let { if (it.any { t -> t.id == track.id }) it else it + track }
            val refreshed = d.copy(subtitles = list)
            detail = refreshed
            updatePlaying { it.copy(detail = refreshed) }
            selectSubtitle(track.id)
            updatePlaying {
                if (it.menu == PlayerMenu.Subtitles) it.copy(online = OnlineState.Results(results, applied = track.label)) else it
            }
        }
    }

    /** Dispatches a remote key's action (see [PlayerKeys]). */
    fun onAction(action: PlayerAction) {
        when (action) {
            PlayerAction.TogglePause -> togglePause()
            PlayerAction.Play -> play()
            PlayerAction.Pause -> pause()
            PlayerAction.SkipBack -> seekBy(-settingsRepo.settings.value.skipBackSeconds)
            PlayerAction.SkipForward -> seekBy(settingsRepo.settings.value.skipForwardSeconds)
            PlayerAction.ShowOverlay, PlayerAction.PassThrough -> showOverlay()
            PlayerAction.Next -> next()
            PlayerAction.Prev -> prev()
            PlayerAction.HideOverlay -> hideOverlay()
            PlayerAction.StopAndExit -> stopAndExit()
            PlayerAction.CancelCountdown -> cancelCountdown()
            PlayerAction.PlayNextNow -> playNextNow()
            PlayerAction.CloseMenu -> closeMenu()
        }
    }

    /** CH+ / Next: switches to the next episode at once. */
    fun next() = switchTo(forward = true)

    /** CH− / Prev: switches to the previous episode at once. */
    fun prev() = switchTo(forward = false)

    /**
     * The item played to its end: one STOP report at the duration (so it counts as watched), the player paused on
     * the last frame, then the next episode after a [AutoplayCountdown.SECONDS] countdown when autoplay is on
     * (read from the settings now) and there is one; otherwise the overlay comes up for Next / replay.
     */
    private fun onEnded() {
        val s = _state.value as? UiState.Playing ?: return
        if (ended || exiting || isSwitching) return
        ended = true
        // On the app scope: the end must reach the server even when the user leaves at once.
        port.durationMs?.takeIf { it > 0 }?.let { duration ->
            endReport = exitScope.launch { reporter.flush(duration / 1000.0, duration / 1000.0, Reason.STOP) }
        }
        hideJob?.cancel()
        // Paused in the state first, so the player's own pause below is not taken for a new one.
        updatePlaying { it.copy(paused = true, ended = true, positionMs = port.durationMs ?: it.positionMs) }
        port.pause()
        val next = countdown.onEnded(hasNext = s.detail.next != null, autoplayEnabled = settingsRepo.settings.value.autoplayNext)
        if (next is AutoplayCountdown.State.Counting) startCountdown(next.secondsLeft) else showOverlay()
    }

    private fun startCountdown(seconds: Int) {
        _countdownActive.value = true
        updatePlaying { it.copy(countdownSeconds = seconds) }
        countdownJob?.cancel()
        countdownJob = viewModelScope.launch {
            while (true) {
                delay(COUNTDOWN_TICK_MS)
                when (val st = countdown.tick()) {
                    is AutoplayCountdown.State.Counting -> updatePlaying { it.copy(countdownSeconds = st.secondsLeft) }
                    AutoplayCountdown.State.Finished -> {
                        countdownJob = null
                        stopCountdown()
                        next()
                        return@launch
                    }
                    AutoplayCountdown.State.Idle -> return@launch
                }
            }
        }
    }

    /** Ends a running countdown (its job too) and takes its banner down; the countdown's state is left alone. */
    private fun stopCountdown() {
        countdownJob?.cancel()
        countdownJob = null
        _countdownActive.value = false
        updatePlaying { if (it.countdownSeconds == null) it else it.copy(countdownSeconds = null) }
    }

    /** OK / ▶ during the countdown: the next episode now (no replay of the ended one). */
    fun playNextNow() {
        if (!_countdownActive.value) return
        countdown.cancel()
        stopCountdown()
        next()
    }

    /**
     * BACK during the countdown: no autoplay for this item. The player stays on the last frame with the overlay
     * up (Next episode focused); a stale tick cannot switch any more.
     */
    fun cancelCountdown() {
        if (!_countdownActive.value) return
        countdown.cancel()
        stopCountdown()
        showOverlay()
    }

    /**
     * Saves the position of the item being left (a SWITCH report, sent on [exitScope] with the position taken
     * now), loads the neighbour and plays it in a new progress session. Presses while a switch is in flight
     * are ignored, so rapid CH+ can neither overlap loads nor skip past an episode.
     */
    private fun switchTo(forward: Boolean) {
        if (exiting || isSwitching) return
        val s = _state.value as? UiState.Playing ?: return
        val target = if (forward) s.detail.next else s.detail.prev
        if (target == null) {
            toaster.show(if (forward) strings.noNextEpisode else strings.noPreviousEpisode)
            return
        }
        isSwitching = true
        countdown.cancel()
        stopCountdown()
        delayJob?.cancel()
        searchJob?.cancel()
        downloadJob?.cancel()
        tickerJob?.cancel()
        port.pause()
        // Sent even while the duration is unknown (as 0): the server ignores the duration then but keeps the session.
        // An item that ended already reported its end (STOP); a SWITCH at the same position would only repeat it.
        val duration = port.durationMs?.takeIf { it > 0 } ?: 0L
        val position = port.currentPositionMs
        val saved = if (ended) endReport else exitScope.launch { reporter.flush(position / 1000.0, duration / 1000.0, Reason.SWITCH) }
        loadJob?.cancel()
        loadJob = viewModelScope.launch {
            try {
                val d = try {
                    api.item(target.id)
                } catch (e: ApiException) {
                    // Stay on the item we have; it is paused with its overlay up.
                    toaster.show(listOf(strings.playbackFailed, e.message.orEmpty()).joinToString(": "))
                    startTicker()
                    // An ended item (a failed autoplay) was paused without the overlay; bring it up (Next focused).
                    showOverlay()
                    return@launch
                }
                // The old item's report must take the old item id before the reporter moves on.
                saved?.join()
                if (exiting) return@launch
                reporter.start(d.item.id)
                startPlayback(d, fromStart = false)
                val label = episodeLabel(d)
                toaster.show(if (forward) strings.nextEpisode(label) else strings.previousEpisode(label))
            } finally {
                isSwitching = false
                holdNextStart = false
            }
        }
    }

    private fun startTicker() {
        tickerJob?.cancel()
        tickerJob = viewModelScope.launch {
            while (isActive) {
                delay(TICK_MS)
                val position = port.currentPositionMs
                val duration = port.durationMs
                updatePlaying { it.copy(positionMs = position, durationMs = duration) }
                checkCues(position)
                // Off the ticker so a slow server never stalls the position; one report in flight at a time.
                if (port.isPlaying && duration != null && duration > 0 && reportJob?.isActive != true) {
                    reportJob = launch { reporter.tick(position / 1000.0, duration / 1000.0) }
                }
                // Not playing and in the foreground: the server hears nothing else from the TV now. Never in the
                // background (the HOME/standby signal); after leaving, this ticker no longer runs. Not on the last
                // frame after the end either: that is not a pause, and a TV left there would hold the computer
                // awake without limit.
                val idleOnScreen = !hostStopped && !port.isPlaying && !ended
                if (keepAliveJob?.isActive != true) keepAliveJob = launch { keepAlive.tick(idleOnScreen) }
            }
        }
    }

    /** OK / Play-Pause: toggles and shows the overlay; pausing reports progress at once. */
    fun togglePause() {
        val s = _state.value as? UiState.Playing ?: return
        if (s.paused) play() else pause()
    }

    /**
     * ▶: resumes and shows the overlay (its hide timer starts again); already playing, only shows it. After the
     * end it replays from the start (the player needs a seek before it plays again). Ignored while a
     * next/previous switch is in flight (the item being left is paused and its position reported).
     */
    fun play() {
        val s = _state.value as? UiState.Playing ?: return
        if (isSwitching) return
        if (ended) {
            countdown.cancel()
            stopCountdown()
            ended = false
            port.seekTo(0)
            port.play()
            updatePlaying { it.copy(paused = false, ended = false, positionMs = 0) }
        } else if (s.paused) {
            port.play()
            updatePlaying { it.copy(paused = false) }
        }
        showOverlay()
    }

    /** ‖: pauses, shows the overlay and reports progress once; already paused, only shows it. */
    fun pause() {
        val s = _state.value as? UiState.Playing ?: return
        if (isSwitching) return
        if (!s.paused) {
            port.pause()
            updatePlaying { it.copy(paused = true, positionMs = port.currentPositionMs) }
            flush(Reason.PAUSE)
        }
        showOverlay()
    }

    /** Skips by [seconds] (negative = back), clamped to the item, and shows the overlay. */
    fun seekBy(seconds: Int) {
        if (_state.value !is UiState.Playing) return
        seekTo(port.currentPositionMs + seconds * 1000L)
    }

    fun seekTo(ms: Long) {
        if (_state.value !is UiState.Playing || isSwitching) return
        val max = port.durationMs ?: Long.MAX_VALUE
        val target = ms.coerceIn(0, max)
        if (ended) {
            // Skipping forward at the end changes nothing; back leaves the end (paused there) and its countdown.
            if (target >= max) return showOverlay()
            countdown.cancel()
            stopCountdown()
            ended = false
            updatePlaying { it.copy(ended = false) }
        }
        port.seekTo(target)
        updatePlaying { it.copy(positionMs = target) }
        showOverlay()
    }

    /**
     * Shows the overlay; it hides [OVERLAY_HIDE_MS] after the last call unless playback is paused or a menu is
     * open.
     */
    fun showOverlay() {
        val s = _state.value as? UiState.Playing ?: return
        if (!s.overlayVisible) _state.value = s.copy(overlayVisible = true)
        hideJob?.cancel()
        if (!s.paused && s.menu == null) {
            hideJob = viewModelScope.launch {
                delay(OVERLAY_HIDE_MS)
                updatePlaying { if (it.paused || it.menu != null) it else it.copy(overlayVisible = false) }
            }
        }
    }

    fun hideOverlay() {
        hideJob?.cancel()
        updatePlaying { it.copy(overlayVisible = false) }
    }

    /**
     * BACK with the overlay hidden, or from the loading / error screen: stops at once and asks to leave; the
     * position is reported on [exitScope] so a slow server never holds the user on this screen.
     */
    fun stopAndExit() {
        if (exiting) return
        exiting = true
        countdown.cancel()
        stopCountdown()
        delayJob?.cancel()
        loadJob?.cancel()
        tickerJob?.cancel()
        hideJob?.cancel()
        if (_state.value is UiState.Playing) {
            port.pause()
            val duration = port.durationMs?.takeIf { it > 0 }
            val position = port.currentPositionMs
            // An item that ended has reported its end already.
            if (duration != null && !ended) exitScope.launch { reporter.flush(position / 1000.0, duration / 1000.0, Reason.STOP) }
        }
        _exitRequested.value = true
    }

    /**
     * The app went to the background: pause and save the position (playback resumes with OK); a running countdown
     * is cancelled, so nothing starts playing unseen.
     */
    fun onHostStopped() {
        if (exiting) return
        hostStopped = true
        if (isSwitching || _state.value is UiState.Loading) holdNextStart = true
        val s = _state.value as? UiState.Playing ?: return
        cancelCountdown()
        if (!s.paused) togglePause()
        // After the PAUSE report took the position: free the decoders and the stream while in the background.
        if (!stoppedInBackground) {
            resumeAtMs = port.currentPositionMs
            port.stop()
            stoppedInBackground = true
        }
    }

    /**
     * The app is in the foreground again: a player stopped in the background is prepared again where it was,
     * paused with the overlay up (OK plays). A load still in flight starts playing as usual.
     */
    fun onHostStarted() {
        hostStopped = false
        if (exiting) return
        if (_state.value is UiState.Loading && !isSwitching) holdNextStart = false
        if (!stoppedInBackground) return
        val s = _state.value as? UiState.Playing ?: return
        val d = detail ?: return
        val plan = currentPlan ?: return
        stoppedInBackground = false
        // The prepared item's tracks are read again: re-apply the choices (one still pending stays).
        pendingText = pendingText ?: s.subtitleChoice
        pendingAudio = pendingAudio ?: if (audioOverridden) s.audioChoice else null
        port.prepare(mediaItem(d, plan), startPositionMs = resumeAtMs)
        hideJob?.cancel()
        updatePlaying { it.copy(paused = true, overlayVisible = true, positionMs = resumeAtMs, buffering = false) }
    }

    private fun fail(message: String) {
        // After BACK the STOP report is already out and the screen is leaving: no second report, no error screen.
        if (exiting || _state.value is UiState.Error) return
        if (_state.value is UiState.Playing && !ended) flush(Reason.STOP)
        countdown.cancel()
        stopCountdown()
        tickerJob?.cancel()
        hideJob?.cancel()
        _state.value = UiState.Error(strings.playbackFailed, message, detail?.fileName)
    }

    private fun flush(reason: Reason) {
        viewModelScope.launch { flushNow(reason) }
    }

    private suspend fun flushNow(reason: Reason) {
        val duration = port.durationMs?.takeIf { it > 0 } ?: return
        reporter.flush(port.currentPositionMs / 1000.0, duration / 1000.0, reason)
    }

    private inline fun updatePlaying(transform: (UiState.Playing) -> UiState.Playing) {
        _state.update { if (it is UiState.Playing) transform(it) else it }
    }

    private fun audioLabel(d: ItemDetail, choice: String?): String {
        val track = d.audio.firstOrNull { "audio:${it.index}" == choice } ?: return strings.audioDefault
        return trackLabel(track)
    }

    private fun subtitleLabel(d: ItemDetail, choice: String): String =
        d.subtitles.firstOrNull { it.id == choice }?.label ?: strings.subtitlesOff

    /** `2. Half Loop` for an episode, the title for a movie. */
    private fun episodeLabel(d: ItemDetail): String =
        d.item.episode?.let { "$it. ${d.item.title}" } ?: d.item.title

    private fun trackLabel(t: Track): String =
        listOfNotNull(t.language?.uppercase(), t.codec).joinToString(" · ")

    override fun onCleared() {
        port.removeListener(listener)
        port.release()
    }

    class Factory(
        private val api: ApiClient,
        private val settingsRepo: SettingsRepo,
        private val reporter: () -> ProgressReporter,
        private val keepAlive: () -> PausedKeepAlive,
        private val toaster: Toaster,
        private val strings: Strings,
        private val itemId: Int,
        private val fromStart: Boolean,
        private val port: () -> PlayerPort,
        private val exitScope: CoroutineScope,
        private val reconnect: suspend () -> Unit,
    ) : ViewModelProvider.Factory {
        @Suppress("UNCHECKED_CAST")
        override fun <T : ViewModel> create(modelClass: Class<T>): T =
            PlayerViewModel(
                api, settingsRepo, reporter(), keepAlive(), toaster, strings, itemId, fromStart, port(), exitScope, reconnect,
            ) as T
    }

    companion object {
        const val TICK_MS = 500L
        const val OVERLAY_HIDE_MS = 4_000L
        const val COUNTDOWN_TICK_MS = 1_000L

        /** Sub delay presses closer together than this re-prepare the item once. */
        const val SUB_DELAY_DEBOUNCE_MS = 400L

        /** A pending text choice: the embedded track the file flags as default, else off. */
        private const val PLAYER_DEFAULT = "player-default"
    }
}

package app.pixelpantry.tv.ui.home

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.tv.material3.Button
import androidx.tv.material3.ButtonDefaults
import androidx.tv.material3.MaterialTheme
import androidx.tv.material3.Text
import app.pixelpantry.tv.R
import app.pixelpantry.tv.api.GenreCount

/** The chip row is shown when there are genres to choose from or a film to pick at random. */
fun hasChipRow(state: HomeViewModel.UiState.Loaded): Boolean = state.random || state.genres.size >= 2

/** The chip row's height: 8 dp above the chips, then the chips. */
val GenreChipRowHeight = 48.dp

/**
 * The row between the hero strip and a section's cards: "Random movie" (when [random]), then "All" and one chip
 * per genre (when there are two or more), the chosen one ([selected]; null is All) filled in. DOWN from any chip
 * goes to [cards], the card that had focus.
 */
@Composable
fun GenreChips(
    genres: List<GenreCount>,
    selected: String?,
    random: Boolean,
    onSelect: (String?) -> Unit,
    onRandom: () -> Unit,
    cards: FocusRequester,
    modifier: Modifier = Modifier,
) {
    LazyRow(
        modifier = modifier.height(GenreChipRowHeight).padding(top = 8.dp).focusProperties { down = cards },
        contentPadding = PaddingValues(horizontal = 48.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (random) item(key = "random") { Chip(stringResource(R.string.random_movie), false, onRandom) }
        if (genres.size >= 2) {
            item(key = "all") { Chip(stringResource(R.string.genre_all), selected == null) { onSelect(null) } }
            items(genres, key = { it.name }) { g ->
                Chip("${g.name} ${g.count}", selected == g.name) { onSelect(g.name) }
            }
        }
    }
}

@Composable
private fun Chip(label: String, selected: Boolean, onClick: () -> Unit) {
    Button(
        onClick = onClick,
        colors = if (selected) {
            ButtonDefaults.colors(
                containerColor = MaterialTheme.colorScheme.primary,
                contentColor = MaterialTheme.colorScheme.onPrimary,
            )
        } else {
            ButtonDefaults.colors()
        },
    ) {
        Text(label)
    }
}

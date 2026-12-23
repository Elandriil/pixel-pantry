package app.pixelpantry.tv.ui.home

/** The genre chosen on each section page, kept while the app runs (a fresh start is back at "All"). */
class GenreMemory {
    private val chosen = mutableMapOf<String, String>()

    fun get(category: String): String? = chosen[category]

    fun set(category: String, genre: String?) {
        if (genre == null) chosen.remove(category) else chosen[category] = genre
    }
}

# Browser slot wake

`inf:work:browser-event` takes a new event kind, `slot`, with whether a slot is held and the wake's once-name, which wakes the task's crewmate once from the home.
It also takes `slot-ended`, with that once-name: what the wake said no longer stands, so the home never delivers it as an offer again, and does not send it if it hears it later.
A computer that runs work keeps its own wait list for a task browser, and sends `slot` when a waiting task's turn comes or its place is kept across a restart there.
It keeps that list only for a home that lists this change: with an older home, a refused open joins no list and its words promise no wake.
It checks the list again as each connection sends either kind, so neither reaches an older home after a reconnect.
It makes a wake only while its connection can send it; a task whose turn comes without one keeps the turn, and its wake goes to the next home that lists this change.
`inf:session:prompt` and `inf:session:steer` take optional `browserSlots`, each with an offer's once-name and its start and end offsets in UTF-16 code units, separately from the text.
The home marks only host-generated offer ranges, including in recovered lane input; text without those ranges remains literal even when it quotes an exact marker.
The same `browser-slot-wake` capability gates the wait list, so an older peer receives no new offer to validate.
No clock reading crosses: that computer alone judges whether an offered slot still stands when its backend consumes the prepared input, and an `input_read` or an undelivered steer names the words the home sent.

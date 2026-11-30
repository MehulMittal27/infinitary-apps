# Browser slot wake

`inf:work:browser-event` takes a new event kind, `slot`, with whether a slot is held and the wake's once-name, which wakes the task's crewmate once from the home.
With a held slot it also carries `until`, when the hold ends, past which the home delivers no offer.
It also takes `slot-ended`, with that once-name: what the wake said no longer stands, so the home never delivers it as an offer again, and does not send it if it hears it later.
A computer that runs work keeps its own wait list for a task browser, and sends `slot` when a waiting task's turn comes or its place is kept across a restart there.
It keeps that list only for a home that lists this change: with an older home, a refused open joins no list and its words promise no wake.
It checks the list again as each connection sends either kind, so neither reaches an older home after a reconnect.
A wake refused unsent that way costs its task no turn: the task keeps its place, and the next home that lists this change is sent the wake for it.

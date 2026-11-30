# Browser slot wake

`inf:work:browser-event` takes a new event kind, `slot`, with whether a slot is held and the wake's once-name, which wakes the task's crewmate once from the home.
A computer that runs work keeps its own wait list for a task browser, and sends `slot` when a waiting task's turn comes or its place is kept across a restart there.
It keeps that list only for a home that lists this change: with an older home, a refused open joins no list and its words promise no wake.

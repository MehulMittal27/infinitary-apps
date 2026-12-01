# Browser notification receipt

`inf:work:browser-slot-queued` reads whether the ordinary inbox has committed a notification under its saved once-name.
The read checks task ownership and closure, has no side effect and enters no request ledger.
A browser slot event's answer optionally includes `queued`, read from that same durable inbox mark after handling the event.
A running browser owner uses the receipt to distinguish an unnotified duplicate from a notified task rejoining before acknowledgement.
It serializes durable notification delivery in saved order, independently of browser admission.
Confirmed-unsent departure may pass on an unspent notification opportunity; a committed or uncertain transmission does not.
A computer that runs work requires this change as well as `browser-slot-wake` before promising or sending browser notifications.
An older home receives neither the new read nor a notification it cannot acknowledge durably.

Captain-facing capacity failures optionally carry `said`, the existing catalog fact shape, on `taskBrowserCommandResultSchema` and the `inf:cards:open-page` response.
The fact retains its count and owning place through work and controlling-view adapters; readers word it in their own language, while older readers keep the English fallback.

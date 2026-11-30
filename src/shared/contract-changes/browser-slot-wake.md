# Browser slot wake

`inf:work:browser-event` takes a new `slot` event with the notification's once-name.
The home wakes the task's crewmate once through its durable inbox, as it does for `page-unanswered`.
Each computer keeps its own first-come wait list and notifies the oldest waiting task when a browser stops.
A wake reserves no capacity and carries no deadline or model-input metadata.
An older home receives no event and no promise of a wake.
The sender checks the capability before every transmission, including reconnect, and defers the same named notification until a compatible home returns.
The owner removes the saved place after the home acknowledges the notification.

The user wants an earlier session loaded: "$ARGUMENTS" (empty means the newest one).

Run this with the shell tool, from the session's folder, with the user's words as one quoted argument:

    node "$(npm root -g)/pxlite/pxlite.mjs" recall "<the user's words>"

Then do what its output says. If it lists sessions instead of page files, show them and ask which one.

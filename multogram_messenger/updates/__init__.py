"""Updating the messenger itself, and only when its user asks for it.

Once a day the messenger learns the number of the newest release (:mod:`layers`)
and says so. Everything after that happens at the press of a button: what is
new is shown, the release file is downloaded, and, at a second press, it takes
the place of this copy.

:mod:`release` tells what a release is made of and whether to trust it,
:mod:`installation` what this copy is and how it can be replaced,
:mod:`updater` downloads, :mod:`handover` changes one version for the other.

The running messenger never replaces itself: the new version does that, or its
installer. So nothing is touched until the new one has proved that it starts on
this computer, and until then the old one goes on working.
"""

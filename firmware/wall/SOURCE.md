# Where this folder comes from

This is the firmware of [pbarcio/flightwall-mini](https://github.com/pbarcio/flightwall-mini), folder `firmware/`, at
commit `77c84918fee6963b0755daa3b843c3cb548d8776` (25 December 2026, version 0.1.7). It is under the MIT License in
[LICENSE](LICENSE). `lib/qrcodegen` is the QR code generator of Project Nayuki, also MIT.

The files are unchanged. Left out: `builder/`, `build.sh`, and `usb.sh`, because they need Linux and Docker. The
scripts in [`..`](..) replace them.

To take a newer version: copy the same files again, change the commit above, and run `pnpm test`. The tests in
`../test` compile this code and check that it shows exactly what our server sends.

# Review SYNAPSE

Start with the [Quick Start](QUICK_START.md) for the restricted stdio lab or [Gateway setup](../gateway/docs/GATEWAY_SETUP.md) for the real gateway’s disposable HTTP test. The [README](../README.md) explains when to use each.

## Three useful review questions

- **The picture:** Would you know whether an image reached the connector or actually displayed? Compare the [recorded checks](VERIFICATION.md#windows-image-and-client-display) with the [container inspection code](../src/visual/image-mime.ts).
- **The missing reply:** If a write’s reply disappeared, what would convince you it was safe to retry? Read the [recovery notes](ENGINEERING_NOTES.md#recovery-under-uncertainty) and the [classification table](../src/visual/classification.ts).
- **The build log:** Is the [diagnostic output](../src/projects/diagnostics.ts) clear about which information is parsed and which is only approximate?

## Run the local checks

From the root of this copy, with Node.js 24 or newer:

```sh
node --test tests/source-review.test.mjs
```

The tests use only synthetic bytes and text. They do not install packages, contact a provider, launch a browser, or run a build command. Read the [Blender render instructions](assets/exhibition/RENDERING.md) if you want to reproduce the artwork instead.

When giving feedback, name the claim or file and give one counterexample. Please use fictional fixtures, not real credentials, output, paths, or screenshots from someone’s machine.

[Back to SYNAPSE](../README.md)

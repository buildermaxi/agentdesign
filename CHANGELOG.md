# Changelog

Written by the release pull request (`docs/releasing.md`). Versions up to 0.2.0 are on the
[releases page](https://github.com/buildermaxi/agentdesign/releases).

## 0.3.0

### Breaking changes

- One MCP URL per server, for every project an agent may reach ([#123](https://github.com/buildermaxi/agentdesign/issues/123)) ([#132](https://github.com/buildermaxi/agentdesign/issues/132))

### Changes

- Look for the card of a layer once its design is no longer behind the question ([#135](https://github.com/buildermaxi/agentdesign/issues/135))
- Say in the README what agentdesign is, show it, and how to try it ([#124](https://github.com/buildermaxi/agentdesign/issues/124)) ([#128](https://github.com/buildermaxi/agentdesign/issues/128))
- Stay on the canvas during a disconnect, and control reconnection per server ([#109](https://github.com/buildermaxi/agentdesign/issues/109)) ([#125](https://github.com/buildermaxi/agentdesign/issues/125))
- Open designs of this machine and of several servers in one window ([#108](https://github.com/buildermaxi/agentdesign/issues/108)) ([#117](https://github.com/buildermaxi/agentdesign/issues/117))
- Choose between both versions of what the person and an agent changed ([#110](https://github.com/buildermaxi/agentdesign/issues/110)) ([#116](https://github.com/buildermaxi/agentdesign/issues/116))
- Drop Cloudflare Access: agentdesign's own sign-in is the only one ([#114](https://github.com/buildermaxi/agentdesign/issues/114))
- Say what agents did since the person last looked, and go through it ([#110](https://github.com/buildermaxi/agentdesign/issues/110)) ([#113](https://github.com/buildermaxi/agentdesign/issues/113))
- Go back and forward with a swipe on a Mac, and from the keyboard ([#111](https://github.com/buildermaxi/agentdesign/issues/111)) ([#112](https://github.com/buildermaxi/agentdesign/issues/112))

### New

- Find the MCP connection and the agents' calls in Settings, with no Agents panel over the canvas ([#147](https://github.com/buildermaxi/agentdesign/issues/147))
- Copy, cut and paste layers, in a design or from one to another ([#143](https://github.com/buildermaxi/agentdesign/issues/143))
- Give agents a guide a quarter as long, with only what is particular to agentdesign ([#140](https://github.com/buildermaxi/agentdesign/issues/140))
- Download the app for a Mac, called AgentDesign in the Dock ([#121](https://github.com/buildermaxi/agentdesign/issues/121)) ([#133](https://github.com/buildermaxi/agentdesign/issues/133))
- Take tokens in border-top, border-right, border-bottom and border-left ([#119](https://github.com/buildermaxi/agentdesign/issues/119)) ([#136](https://github.com/buildermaxi/agentdesign/issues/136))
- Show the projects of each environment in Home, and search them all ([#108](https://github.com/buildermaxi/agentdesign/issues/108)) ([#126](https://github.com/buildermaxi/agentdesign/issues/126))

### Fixed

- Agents know which design you have in front while the app's window is minimized or covered ([#150](https://github.com/buildermaxi/agentdesign/issues/150))
- keep the app and server responsive with very long content ([#142](https://github.com/buildermaxi/agentdesign/issues/142))

<details>
<summary>Behind the scenes</summary>

- Show the app as it is now in the README's pictures ([#151](https://github.com/buildermaxi/agentdesign/issues/151))
- Wait for the server to know the tab in front before an agent asks for the selection ([#148](https://github.com/buildermaxi/agentdesign/issues/148))
- Refuse a test that a busy machine fails, by a limit in wall-clock time ([#145](https://github.com/buildermaxi/agentdesign/issues/145))
- open the Mac's disk image again when macOS is still busy with it ([#146](https://github.com/buildermaxi/agentdesign/issues/146))
- Run the tests without filling the machine's memory, and wait for a save on a busy one ([#141](https://github.com/buildermaxi/agentdesign/issues/141))
- make small versions, 0.3.1 and not 0.4.0, unless something breaks ([#139](https://github.com/buildermaxi/agentdesign/issues/139))
- Release from a pull request that is always ready ([#121](https://github.com/buildermaxi/agentdesign/issues/121)) ([#127](https://github.com/buildermaxi/agentdesign/issues/127))
- center the README's header, with the icon and links ([#129](https://github.com/buildermaxi/agentdesign/issues/129))

</details>

[Every change since 0.2.0](https://github.com/buildermaxi/agentdesign/compare/v0.2.0...v0.3.0)

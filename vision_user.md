this is a project that inspired by billion context `https://github.com/ranxianglei/billion-context` during use it, while found multiple caveate frustration to use, so i want to build a verions for personal usage, while preserve most essential functions and plus features that i needed.

problem of billion context:
- the wire up between billion context to harness is too messy, because it want to support almost every popular harnesses, while i only use claude code (cli, never app) and pi (cli)
- configureration is messy too. i still don't know why my claude code keep use billion context on port 18789
- it change the upstream of too many things, besides the model itself, the auto mode in claude-code is changed by it too, which i don't need.
- i don't know how it works in claude-code, sometimes through acp, sometimes through mcp, while mcp tool is never called, makes many quirks to use.
- session data hard to track and delete if a session ends

essentials from billion context i want to keep:
- the idea that compact context window and structure it works very well, i need this part of behavior exactly to the original one.
- built-in upstream proxy, currently i already set 10808 proxy in claude code any way, it can be also set in billion context so upstream can go through the same network environment.
- webui summary, very clean and useful info

more features:
- scoped config, i want a config file in a project that override the global one, and i can change some settings like max context window for different model in different project.


## feedbacks


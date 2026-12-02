-- Runs rex/rex-info.lua against a fake `rex` global and checks which Rex
-- calls each action makes. Usage: luajit test/lua/rex-info_spec.lua <path to rex-info.lua>
-- Exits non-zero on the first failed check.

local LUA_FILE = assert(arg[1], "usage: rex-info_spec.lua <rex-info.lua>")

local state, calls, actions

--- A fresh fake Rex: `blocks` as list_blocks returns them, `pwds` by block id
--- (nil = no OSC 7 report yet). git's toplevel of a directory is the directory.
local function fake_rex(blocks, pwds)
  state = { blocks = blocks, pwds = pwds, next_id = 0 }
  calls = {}
  actions = {}
  local function record(name, params) calls[#calls + 1] = { name = name, params = params } end
  _G.rex = {
    log = function() end,
    bind = function() end,
    action = function(def) actions[def.name] = def end,
    exec = function(argv) return { ok = true, stdout = argv[3] .. "\n" } end,
    call = function(method, params)
      if method == "block.method" then return { pwd = state.pwds[params.block_id] } end
      record(method, params)
      return {}
    end,
    layout = { block = function(def) return def end },
    session = {
      list_blocks = function() return { blocks = state.blocks } end,
      detach_block = function(p) record("detach_block", p) return {} end,
      move_block = function(p) record("move_block", p) return {} end,
      new_split = function(p)
        record("new_split", p)
        state.next_id = state.next_id + 1
        local id = "block:new" .. state.next_id
        -- The new panel is placed in the anchor's window and has not reported its directory yet.
        state.blocks[#state.blocks + 1] = { block_id = id, label = "rex-info", placement = "placed", window_id = "w1" }
        return { anchor_id = p.anchor_id, block_ids = { id } }
      end,
    },
  }
  dofile(LUA_FILE)
end

local CTX = { session_id = "s1", block_id = "block:me" }
local function me() return { block_id = "block:me", label = "", placement = "placed", window_id = "w1" } end

local function run(name, args)
  calls = {}
  actions[name].run(CTX, args or {})
end

local function names()
  local out = {}
  for _, c in ipairs(calls) do out[#out + 1] = c.name end
  return table.concat(out, ",")
end

local failures = 0
local function check(label, got, want)
  if got ~= want then
    failures = failures + 1
    io.stderr:write(("FAIL %s: got %q, want %q\n"):format(label, tostring(got), tostring(want)))
  end
end

-- Show with no panel opens one; a second show before the panel reports its
-- directory is a no-op (requested root matches).
fake_rex({ me() }, { ["block:me"] = "/repo/a" })
run("rex_info_show")
check("first show", names(), "new_split")
check("first show command root", calls[1].params.layout.options.cwd, "/repo/a")
run("rex_info_show")
check("second show, panel starting", names(), "")
run("rex_info_show", { dir = "/repo/a" })
check("show with the same dir, panel starting", names(), "")

-- A starting panel opened for another repository is replaced, not kept.
run("rex_info_show", { dir = "/repo/b" })
check("show for another repo, panel starting", names(), "new_split,block.close")
check("closed the old panel", calls[2].params.block_id, "block:new1")

-- After the replacement the new panel's requested root is /repo/b.
state.blocks = { me(), { block_id = "block:new2", label = "rex-info", placement = "placed", window_id = "w1" } }
run("rex_info_show", { dir = "/repo/b" })
check("show for the replacement's repo", names(), "")

-- A placed panel with neither a pwd nor a requested root (config reloaded)
-- counts as shown.
fake_rex({ me(), { block_id = "block:old", label = "rex-info", placement = "placed", window_id = "w1" } }, { ["block:me"] = "/repo/a" })
run("rex_info_show", { dir = "/repo/b" })
check("unknown panel counts as shown", names(), "")

-- A placed panel that reports its directory is compared by it.
fake_rex({ me(), { block_id = "block:p", label = "rex-info", placement = "placed", window_id = "w1" } }, { ["block:me"] = "/repo/a", ["block:p"] = "file://host/repo/a" })
run("rex_info_show")
check("shown for this repo", names(), "")
run("rex_info_show", { dir = "/repo/b" })
check("shown for another repo", names(), "new_split,block.close")

-- Hide: detaches the panel placed here, nothing otherwise.
fake_rex({ me(), { block_id = "block:p", label = "rex-info", placement = "placed", window_id = "w1" } }, { ["block:me"] = "/repo/a" })
run("rex_info_hide")
check("hide placed", names(), "detach_block")
fake_rex({ me(), { block_id = "block:p", label = "rex-info", placement = "detached" } }, { ["block:me"] = "/repo/a" })
run("rex_info_hide")
check("hide detached", names(), "")
fake_rex({ me() }, { ["block:me"] = "/repo/a" })
run("rex_info_hide")
check("hide none", names(), "")

-- Toggle, as on feat/v1-panel: placed here hides; detached with the same
-- root moves; detached with another or an unknown directory is replaced;
-- none opens.
fake_rex({ me(), { block_id = "block:p", label = "rex-info", placement = "placed", window_id = "w1" } }, { ["block:me"] = "/repo/a" })
run("rex_info_toggle")
check("toggle placed", names(), "detach_block")
fake_rex({ me(), { block_id = "block:p", label = "rex-info", placement = "detached" } }, { ["block:me"] = "/repo/a", ["block:p"] = "/repo/a" })
run("rex_info_toggle")
check("toggle detached same repo", names(), "move_block")
fake_rex({ me(), { block_id = "block:p", label = "rex-info", placement = "detached" } }, { ["block:me"] = "/repo/a", ["block:p"] = "/repo/b" })
run("rex_info_toggle")
check("toggle detached other repo", names(), "new_split,block.close")
fake_rex({ me(), { block_id = "block:p", label = "rex-info", placement = "detached" } }, { ["block:me"] = "/repo/a" })
run("rex_info_toggle")
check("toggle detached unknown dir", names(), "new_split,block.close")
fake_rex({ me() }, { ["block:me"] = "/repo/a" })
run("rex_info_toggle")
check("toggle none", names(), "new_split")
-- Toggle never uses the requested root: a just-opened panel hidden right away
-- and toggled again with no pwd yet is replaced, as before.
state.blocks[2].placement = "detached"
state.blocks[2].window_id = nil
run("rex_info_toggle")
check("toggle detached starting panel", names(), "new_split,block.close")

if failures > 0 then os.exit(1) end
print("ok")

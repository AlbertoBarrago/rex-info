-- rex-info: a panel beside the focused pane with its repository's git
-- status, branch commits, pull request checks and worktrees.
--
-- Install:
--   cp "$(npm root -g)/rex-info/rex/rex-info.lua" ~/.config/rex/
--   echo 'require("rex-info")' >> ~/.config/rex/init.lua
--   rex config check && rex config reload
--
-- Then, in a pane sitting in your project:
--   ctrl+b i   show or hide the panel (rex_info_toggle)
--
-- Hiding detaches the panel's block instead of closing it: the process keeps
-- running and comes back as it was. When the focused pane is in another
-- repository, the hidden panel is closed and a fresh one opens for it.
--
-- The directory is the one the focused terminal reports (OSC 7: zsh, fish
-- and most prompts report it). The panel reports its own directory the same
-- way, which is how a hidden panel is matched to a repository.

-- Program to run. Use an absolute path if Rex still can't find it.
local REX_INFO_BIN = "rex-info"

-- Label of the panel's block: how the action finds it again.
local LABEL = "rex-info"

-- Share of the width kept by the focused pane; the panel gets the rest.
local RATIO = 0.7

local TERMINAL = "com.superlogical.terminal"

-- Rex runs commands with its own environment, which skips ~/.zshrc. Common
-- user bin dirs are prepended so an `npm link`ed binary, git, gh, rex-nvim
-- and `node` are found, including node from version managers (volta, mise,
-- asdf, fnm). With nvm, set REX_INFO_BIN above to an absolute path, or add
-- nvm's current bin directory here.
local home = os.getenv("HOME") or ""
local EXTRA_PATH = {
  home .. "/.local/bin",
  home .. "/.npm-global/bin",
  home .. "/.n/bin",
  home .. "/.volta/bin",
  home .. "/.local/share/mise/shims",
  home .. "/.asdf/shims",
  home .. "/.local/state/fnm_multishells/default/bin",
  "/opt/homebrew/bin",
  "/usr/local/bin",
}

local function search_path()
  return table.concat(EXTRA_PATH, ":") .. ":" .. (os.getenv("PATH") or "/usr/bin:/bin")
end

local function fail(msg)
  rex.log("warn", "rex-info: " .. msg)
  error("rex-info: " .. msg, 0)
end

--- A path from a pwd report. Only a file://host/path URL (OSC 7) is
--- percent-encoded; a plain path is returned as is, since a literal "%41"
--- in a directory name must stay "%41".
local function decode_pwd(pwd)
  if pwd:sub(1, 7) ~= "file://" then return pwd end
  local path = pwd:gsub("^file://[^/]*", "")
  path = path:gsub("%%(%x%x)", function(h) return string.char(tonumber(h, 16)) end)
  return path
end

--- The working directory a terminal block last reported, or nil.
local function block_dir(ctx, block_id)
  local res = rex.call("block.method", {
    session_id = ctx.session_id,
    block_id   = block_id,
    method     = "pwd",
    args       = {},
  })
  if res == nil or res.pwd == nil or res.pwd == "" then return nil end
  return decode_pwd(res.pwd)
end

--- The focused terminal's working directory.
local function focused_dir(ctx)
  local dir = block_dir(ctx, ctx.block_id)
  if dir == nil then fail("the focused pane reports no working directory (no OSC 7)") end
  return dir
end

--- The top of the repository around dir, as git prints it (symlinks resolved,
--- like the panel's own report), or dir itself outside a repository: the
--- panel then says so and waits for one.
local function repo_root(dir)
  local r = rex.exec({ "git", "-C", dir, "rev-parse", "--show-toplevel" }, { env = { PATH = search_path() }, timeout = 10 })
  if r ~= nil and r.ok then
    -- Only the newline git adds: a directory name may end in spaces.
    local root = r.stdout:gsub("\n+$", "")
    if root ~= "" then return root end
  end
  return dir
end

--- The panel's block, preferring one placed in `window_id`; and the focused block's entry.
local function find_blocks(ctx)
  local res, err = rex.session.list_blocks{}
  if res == nil then fail("cannot list blocks: " .. tostring(err)) end
  local panel, focused
  for _, b in ipairs(res.blocks or {}) do
    if b.block_id == ctx.block_id then focused = b end
  end
  local window = focused and focused.window_id
  for _, b in ipairs(res.blocks or {}) do
    if b.label == LABEL then
      local here = b.placement == "placed" and window ~= nil and b.window_id == window
      if panel == nil or here then panel = b end
      if here then break end
    end
  end
  return panel, window
end

local function close_block(ctx, block_id)
  local _, err = rex.call("block.close", { session_id = ctx.session_id, block_id = block_id })
  if err ~= nil then fail("opened the new panel, but cannot close the old one: " .. tostring(err)) end
end

local function open_panel(ctx, root)
  local _, err = rex.session.new_split{
    anchor_id = ctx.block_id,
    direction = "horizontal",
    side      = "after",
    ratio     = RATIO,
    focus     = false,
    layout    = rex.layout.block{
      flavor  = "com.superlogical.terminal.shell",
      label   = LABEL,
      options = {
        -- env sets PATH for rex-info itself, since a terminal block starts with Rex's environment.
        command = { "/usr/bin/env", "PATH=" .. search_path(), REX_INFO_BIN, "ui", "-C", root },
        cwd     = root,
      },
    },
  }
  if err ~= nil then fail("cannot open the panel: " .. tostring(err)) end
end

local function show_beside(ctx, block_id)
  local _, err = rex.session.move_block{
    block_id        = block_id,
    anchor_block_id = ctx.block_id,
    direction       = "horizontal",
    side            = "after",
    ratio           = RATIO,
  }
  if err ~= nil then fail("cannot show the panel: " .. tostring(err)) end
end

rex.action{
  name        = "rex_info_toggle",
  title       = "Project Info: Toggle",
  description = "Show or hide a panel with the focused pane's git status, commits, pull request and worktrees.",
  keywords    = "project info git status branch commits pull request pr checks worktrees panel",
  run         = function(ctx, args)
    if ctx.block_id == nil then fail("no focused pane") end
    local panel, window = find_blocks(ctx)

    -- Shown in this window: hide it, keeping the process (and its state) alive.
    -- Checked first, so toggling works with the panel itself focused.
    if panel ~= nil and panel.placement == "placed" and panel.window_id == window then
      local _, err = rex.session.detach_block{ block_id = panel.block_id }
      if err ~= nil then fail("cannot hide the panel: " .. tostring(err)) end
      return
    end

    local root = repo_root(focused_dir(ctx))
    if panel == nil then
      open_panel(ctx, root)
      return
    end
    -- Hidden, or in another window: bring it here if it shows this repository.
    if block_dir(ctx, panel.block_id) == root then
      show_beside(ctx, panel.block_id)
      return
    end
    -- Another repository: open the new panel first, and close the old one
    -- (by the id captured above) only once that worked. open_panel raises on
    -- failure, so a failed split keeps the old panel and shows the error.
    local old_id = panel.block_id
    open_panel(ctx, root)
    close_block(ctx, old_id)
  end,
}

-- Change or remove this line to pick your own key.
rex.bind("ctrl+b>i", "rex_info_toggle")

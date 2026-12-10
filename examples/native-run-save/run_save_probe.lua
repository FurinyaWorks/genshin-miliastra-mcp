-- Use the same three-button control and the same length in all three playtests.
local Bridge = require("run_save_bridge")
local bridge, action, expected

local function snapshot(length)
    local data = {}
    for index = 0, length - 1 do
        local values = {-2147483647 + index, 2147483647 - index, 0, 17, -32}
        data[index + 1] = values[1 + index % 5]
    end
    return data
end

local function matches(left, right)
    if not left or #left ~= #right then return false end
    for index, value in ipairs(right) do
        if left[index] ~= value then return false end
    end
    return true
end

local function request(name, send)
    if action then return end
    action = name
    local reqId, errorStatus = send()
    if not reqId then
        action = nil
        print("RUN_SAVE_PROBE action=" .. name .. " status=" .. errorStatus .. " passed=false")
    end
end

local function onResult(reqId, status, values)
    local finished = action
    action = nil
    local expectData = finished == "save" or finished == "restore"
    local passed
    if expectData then
        passed = status == "OK_DATA" and matches(values, expected)
    else
        passed = status == "OK_EMPTY" and values ~= nil and #values == 0
    end
    print("RUN_SAVE_PROBE action=" .. finished .. " reqId=" .. reqId .. " status=" .. status ..
        " length=" .. (values and tostring(#values) or "-") .. " passed=" .. tostring(passed))
    if finished == "restore" and passed then request("clear", bridge.clear) end
end

function OnStart()
    local root = script.object
    local length = script:GetParam("length")
    bridge = Bridge.new(length, onResult)
    expected = snapshot(length)
    root.showCursor = true
    root:GetChild("saveRun"):AddCursorEventListener(Enum.CursorEventType.CursorClick, function()
        request("save", function() return bridge.save(expected) end)
    end)
    root:GetChild("restoreClearRun"):AddCursorEventListener(Enum.CursorEventType.CursorClick, function()
        request("restore", bridge.load)
    end)
    root:GetChild("verifyEmptyRun"):AddCursorEventListener(Enum.CursorEventType.CursorClick, function()
        request("verify-empty", bridge.load)
    end)
    script:EnableUpdate(true)
    print("RUN_SAVE_PROBE ready length=" .. length)
end

function OnUpdate(dt) bridge.update(dt) end

function OnDestroy()
    if bridge then bridge.close() end
end

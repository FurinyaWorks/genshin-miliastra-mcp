-- Runs only in stock Lua with a fake transport, never in the client script sandbox.
local bridgePath, expectedChecksum, probePath = arg[1], tonumber(arg[2]), arg[3]
local messages, results, receive = {}, {}, nil
local bridge

game = {}
function game.ServerSignal(name)
    assert(name == "runSaveRequest")
    local args = {}
    local signal = {}
    function signal:AddInt(value) args[#args + 1] = value end
    function signal:AddIntList(value) args[#args + 1] = value end
    function signal:SendSignal() messages[#messages + 1] = args end
    return signal
end

script = {}
function script:RegisterServerSignalHandler(name, handler)
    assert(name == "runSaveAck")
    receive = handler
end
function script:UnregisterServerSignalHandler(name)
    assert(name == "runSaveAck")
    receive = nil
end

local data = {}
for index = 0, 63 do
    local values = {-2147483647 + index, 2147483647 - index, 0, 17, -32}
    data[index + 1] = values[1 + index % 5]
end
local function record(reqId, status, values)
    results[#results + 1] = {reqId, status, values}
end
local Bridge = assert(loadfile(bridgePath))()
bridge = Bridge.new(64, record)
for _, invalid in ipairs({{1.1}, {0 / 0}, {math.huge}, {[1] = 1, [3] = 3}, {-2147483648}, {2147483648}, {true}, "bad"}) do
    local id, status = bridge.save(invalid)
    assert(id == nil and status == "ERR_REJECTED")
end
local oversized = {}
for index = 1, 65 do oversized[index] = index end
assert(bridge.save(oversized) == nil)
assert(#messages == 0)

local written = assert(bridge.save(data))
assert(bridge.load() == nil, "one outstanding request at a time")
local sent = messages[1]
assert(sent[1] == written and sent[2] == 1 and sent[3] == 64 and sent[4] == expectedChecksum)
for index = 1, 64 do assert(sent[5][index] == data[index]) end
receive("runSaveAck", {written + 1, 3, 1, 0, {0}})
assert(#results == 0, "another request must not satisfy this call")
receive("runSaveAck", {written, 1, 64, expectedChecksum, sent[5]})
assert(results[1][1] == written and results[1][2] == "OK_DATA")
for index = 1, 64 do assert(results[1][3][index] == data[index]) end

local loaded = assert(bridge.load())
receive("runSaveAck", {loaded, 1, 64, expectedChecksum + 1, sent[5]})
assert(results[2][1] == loaded and results[2][2] == "ERR_READ_FAILED" and results[2][3] == nil)

local crossed = assert(bridge.save({0}))
receive("runSaveAck", {crossed, 1, 1, expectedChecksum, sent[5]})
assert(results[3][2] == "ERR_READ_FAILED")

local overwritten = assert(bridge.save({7}))
-- A well-formed ACK for a different one-element list must still fail write verification.
receive("runSaveAck", {overwritten, 1, 1, 8 * 32719 + 8, {8}})
assert(results[4][2] == "ERR_READ_FAILED")

local cleared = assert(bridge.clear())
assert(messages[#messages][2] == 3 and messages[#messages][3] == 0)
receive("runSaveAck", {cleared, 2, 0, 0, {}})
assert(results[5][2] == "OK_EMPTY" and #results[5][3] == 0)

local missing = assert(bridge.load())
receive("runSaveAck", {missing, 4, 1, 0, {0}})
assert(results[6][2] == "ERR_READ_FAILED" and results[6][3] == nil)
local rejected = assert(bridge.load())
receive("runSaveAck", {rejected, 3, 1, 0, {0}})
assert(results[7][2] == "ERR_REJECTED" and results[7][3] == nil)

local lost = assert(bridge.load())
bridge.update(10)
assert(results[8][1] == lost and results[8][2] == "ERR_READ_FAILED")
receive("runSaveAck", {lost, 2, 0, 0, {}})
assert(#results == 8)
bridge.close()
assert(receive == nil)
print("RUN_SAVE_LUA_OK items=64 results=8 malformed_input_rejected=true")


-- Follow the packaged control's three actions within the stock Lua harness.
package.preload.run_save_bridge = function() return Bridge end
local click, lines = {}, {}
script.object = {}
function script.object:GetChild(name)
    return {AddCursorEventListener = function(_, _, callback) click[name] = callback end}
end
function script:GetParam(name) assert(name == "length"); return 64 end
function script:EnableUpdate(enabled) assert(enabled == true) end
Enum = {CursorEventType = {CursorClick = 1}}
local console = print
print = function(line) lines[#lines + 1] = line end
assert(loadfile(probePath))()

OnStart()
click.saveRun()
local write = messages[#messages]
assert(write[1] == 1 and write[2] == 1)
receive("runSaveAck", {write[1], 1, 64, expectedChecksum, data})
assert(lines[#lines]:find("action=save reqId=1 status=OK_DATA length=64 passed=true", 1, true))
-- Optional first-run rejection checklist. Every click may send at most one signal.
local before = #messages
click.verifyRejectedRun()
assert(#messages == before, "noninteger check must be client-side")
assert(lines[#lines]:find("case=non-integer phase=reject reqId=- status=ERR_REJECTED passed=true", 1, true))
local cases = {"non-integer", "stale", "length", "checksum", "overlong"}
local lastAccepted, nextId = 1, 2
for _, name in ipairs(cases) do
    local rejectedId
    if name ~= "non-integer" then
        before = #messages
        click.verifyRejectedRun()
        assert(#messages == before + 1)
        local packet = messages[#messages]
        rejectedId = packet[1]
        assert(packet[2] == 1, "malformed request must attempt a write")
        assert(packet[1] == (name == "stale" and lastAccepted or nextId))
        if name ~= "stale" then nextId = nextId + 1 end
        assert(packet[3] == (name == "length" and 2 or name == "overlong" and 65 or 1))
        assert(packet[4] == (name == "checksum" and 1 or 0))
        assert(#packet[5] == (name == "overlong" and 65 or 1))
        for _, item in ipairs(packet[5]) do assert(item == 0) end
        click.verifyRejectedRun()
        assert(#messages == before + 1, "still waiting for result")
        receive("runSaveAck", {packet[1] + 100, 3, 1, 0, {0}})
        assert(#messages == before + 1, "a different request id cannot continue this test")
        receive("runSaveAck", {packet[1], 3, 1, 0, {0}})
        assert(#messages == before + 1, "reject ACK must not automatically send a read")
        assert(lines[#lines]:find("case=" .. name .. " phase=reject reqId=" .. packet[1] ..
            " status=ERR_REJECTED passed=true", 1, true))
    end
    before = #messages
    click.verifyRejectedRun()
    assert(#messages == before + 1)
    local readback = messages[#messages]
    assert(readback[1] == nextId and readback[2] == 2 and #readback[5] == 0)
    lastAccepted, nextId = nextId, nextId + 1
    if rejectedId then
        local reports = #lines
        receive("runSaveAck", {rejectedId, 3, 1, 0, {0}})
        assert(#lines == reports, "the previous rejection ACK must not satisfy a pending readback")
    end
    receive("runSaveAck", {lastAccepted, 1, 64, expectedChecksum, data})
    assert(#messages == before + 1, "read ACK must not automatically send the next trial")
    assert(lines[#lines]:find("case=" .. name .. " phase=readback reqId=" .. lastAccepted ..
        " status=OK_DATA matched=64 passed=true", 1, true))
end
before = #messages
click.verifyRejectedRun()
assert(#messages == before, "no network request after the checklist passes")
OnDestroy()
assert(receive == nil, "the probe must remove its own active listener")

OnStart()
click.restoreClearRun()
local read = messages[#messages]
assert(read[1] == 1 and read[2] == 2)
receive("runSaveAck", {read[1], 1, 64, expectedChecksum, data})
assert(lines[#lines]:find("action=restore reqId=1 status=OK_DATA length=64 passed=true", 1, true))
local clearCommand = messages[#messages]
assert(clearCommand[1] == 2 and clearCommand[2] == 3)
receive("runSaveAck", {clearCommand[1], 2, 0, 0, {}})
assert(lines[#lines]:find("action=clear reqId=2 status=OK_EMPTY length=0 passed=true", 1, true))
OnDestroy()

OnStart()
click.verifyEmptyRun()
local emptyRead = messages[#messages]
assert(emptyRead[1] == 1 and emptyRead[2] == 2)
receive("runSaveAck", {emptyRead[1], 4, 1, 0, {0}})
assert(lines[#lines]:find("action=verify-empty reqId=1 status=ERR_READ_FAILED length=- passed=false", 1, true))
click.verifyEmptyRun()
receive("runSaveAck", {2, 2, 0, 0, {}})
assert(lines[#lines]:find("action=verify-empty reqId=2 status=OK_EMPTY length=0 passed=true", 1, true))
OnDestroy()
-- A real mismatch or timeout stops sending further malformed saves.
for _, fault in ipairs({"mismatch", "timeout"}) do
    OnStart()
    click.saveRun()
    receive("runSaveAck", {1, 1, 64, expectedChecksum, data})
    click.verifyRejectedRun()
    click.verifyRejectedRun()
    if fault == "mismatch" then
        local altered = {}
        for index, value in ipairs(data) do altered[index] = value end
        altered[64] = altered[64] + 1
        receive("runSaveAck", {2, 1, 64, expectedChecksum, altered})
        assert(lines[#lines]:find("phase=readback reqId=2 status=OK_DATA matched=- passed=false", 1, true))
    else
        OnUpdate(10)
        assert(lines[#lines]:find("phase=readback reqId=2 status=ERR_READ_FAILED matched=- passed=false", 1, true))
    end
    before = #messages
    click.verifyRejectedRun()
    assert(#messages == before)
    OnDestroy()
end
print = console
print("RUN_SAVE_PROBE_LUA_OK manual_actions=3 matched_length=64 failure_distinct=true reject_cases=5 late_ack_ignored=true")

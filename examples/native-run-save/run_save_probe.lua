-- Use the same control and length in all three playtests.
local Bridge = require("run_save_bridge")
local bridge, action, expected, savedReqId, rejectProbe
local rejectCases = {"non-integer", "stale", "length", "checksum", "overlong"}
local statuses = {"OK_DATA", "OK_EMPTY", "ERR_REJECTED", "ERR_READ_FAILED"}

local function snapshot(length)
    local data = {}
    for index = 0, length - 1 do
        local values = {-2147483647 + index, 2147483647 - index, 0, 17, -32}
        data[index + 1] = values[1 + index % 5]
    end
    return data
end

local function matches(left, right)
    if type(left) ~= "table" or #left ~= #right then return false end
    for index, value in ipairs(right) do
        if left[index] ~= value then return false end
    end
    return true
end

local function request(name, send)
    if action or rejectProbe then return end
    savedReqId = nil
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
    if not finished then return end
    local expectData = finished == "save" or finished == "restore"
    local passed
    if expectData then
        passed = status == "OK_DATA" and matches(values, expected)
    else
        passed = status == "OK_EMPTY" and values ~= nil and #values == 0
    end
    print("RUN_SAVE_PROBE action=" .. finished .. " reqId=" .. reqId .. " status=" .. status ..
        " length=" .. (values and tostring(#values) or "-") .. " passed=" .. tostring(passed))
    if finished == "save" and passed then savedReqId = reqId end
    if finished == "restore" and passed then request("clear", bridge.clear) end
end

local function reportRejection(name, phase, reqId, status, passed)
    local matched = phase == "readback" and (" matched=" .. (passed and #expected or "-")) or ""
    print("RUN_SAVE_REJECT case=" .. name .. " phase=" .. phase .. " reqId=" .. tostring(reqId or "-") ..
        " status=" .. status .. matched .. " passed=" .. tostring(passed))
end

local function onRejectAck(_, params)
    local pending = rejectProbe.pending
    if not pending or type(params) ~= "table" or params[1] ~= pending.id then return end
    local name = rejectCases[rejectProbe.index]
    local status = statuses[params[2]] or "UNKNOWN"
    local data, passed = params[5], false
    rejectProbe.pending = nil
    if rejectProbe.readback then
        passed = status == "OK_DATA" and params[3] == #expected and matches(data, expected)
        reportRejection(name, "readback", pending.id, status, passed)
        if passed then
            rejectProbe.lastAccepted = pending.id
            rejectProbe.index = rejectProbe.index + 1
            rejectProbe.readback = false
        end
    else
        passed = status == "ERR_REJECTED" and params[3] == 1 and params[4] == 0 and
            type(data) == "table" and #data == 1 and data[1] == 0
        reportRejection(name, "reject", pending.id, status, passed)
        if passed then rejectProbe.readback = true end
    end
    if not passed then rejectProbe.failed = true end
end

local function verifyRejected()
    if action then return end
    if not savedReqId then
        print("RUN_SAVE_REJECT status=SAVE_FIRST")
        return
    end
    if not rejectProbe then
        local id, status = bridge.save({1.5})
        local refused = not id and status == "ERR_REJECTED"
        reportRejection(rejectCases[1], "reject", id, status or "UNEXPECTED_SEND", refused)
        if not refused then
            savedReqId = nil
            return
        end
        bridge.close()
        rejectProbe = {index = 1, lastAccepted = savedReqId, nextId = savedReqId + 1, readback = true}
        script:RegisterServerSignalHandler("runSaveAck", onRejectAck)
        return
    end

    local name = rejectCases[rejectProbe.index]
    if not name or rejectProbe.pending or rejectProbe.failed then return end
    local replay = not rejectProbe.readback and name == "stale"
    local id = replay and rejectProbe.lastAccepted or rejectProbe.nextId
    local op, length, sum, data = 2, 0, 0, {}
    if not rejectProbe.readback then
        op, length, data = 1, 1, {0}
        if name == "length" then length = 2 end
        if name == "checksum" then sum = 1 end
        if name == "overlong" then
            length = #expected + 1
            if length > 1000 then
                reportRejection(name, "reject", nil, "TRANSPORT_LIMIT", false)
                rejectProbe.failed = true
                return
            end
            for index = 2, length do data[index] = 0 end
        end
    end
    if not replay then rejectProbe.nextId = id + 1 end
    rejectProbe.pending = {id = id, elapsed = 0}
    local signal = game.ServerSignal("runSaveRequest")
    signal:AddInt(id)
    signal:AddInt(op)
    signal:AddInt(length)
    signal:AddInt(sum)
    signal:AddIntList(data)
    signal:SendSignal()
end

function OnStart()
    local root = script.object
    local length = math.tointeger(script:GetParam("length"))
    savedReqId, rejectProbe = nil, nil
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
    local rejectButton = root:GetChild("verifyRejectedRun")
    if rejectButton then rejectButton:AddCursorEventListener(Enum.CursorEventType.CursorClick, verifyRejected) end
    script:EnableUpdate(true)
    print("RUN_SAVE_PROBE ready length=" .. length)
end

function OnUpdate(dt)
    if not rejectProbe then
        bridge.update(dt)
        return
    end
    local pending = rejectProbe.pending
    if not pending then return end
    pending.elapsed = pending.elapsed + dt
    if pending.elapsed >= 10 then
        local phase = rejectProbe.readback and "readback" or "reject"
        reportRejection(rejectCases[rejectProbe.index], phase, pending.id, "ERR_READ_FAILED", false)
        rejectProbe.pending, rejectProbe.failed = nil, true
    end
end

function OnDestroy()
    if rejectProbe then script:UnregisterServerSignalHandler("runSaveAck") end
    if bridge then bridge.close() end
end

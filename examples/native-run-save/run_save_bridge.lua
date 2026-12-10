local Bridge = {}
local statuses = {"OK_DATA", "OK_EMPTY", "ERR_REJECTED", "ERR_READ_FAILED"}
local save, load, clear = 1, 2, 3
local maxInteger = 2147483647

local function integer(value)
    return math.type(value) == "integer" and value >= -maxInteger and value <= maxInteger
end

local function copyList(data, capacity)
    if type(data) ~= "table" then return nil end
    local length, last = 0, 0
    for index, value in next, data do
        if not integer(index) or index < 1 or index > capacity or not integer(value) then return nil end
        length = length + 1
        if index > last then last = index end
    end
    if last ~= length then return nil end
    local copy = {}
    for index = 1, length do copy[index] = data[index] end
    return copy
end

local function checksum(data)
    local high, low = 0, 0
    for _, value in ipairs(data) do
        high = (high * 251 + value % 32749) % 32749
        low = (low * 263 + value % 32719) % 32719
    end
    return high * 32719 + low
end

-- Instantiate once per client script lifetime. The player graph holds its own per-session high-water mark.
function Bridge.new(capacity, onResult)
    assert(integer(capacity) and capacity > 0 and capacity <= 1000)
    assert(type(onResult) == "function")
    local nextId, pending, closed = 0, nil, false
    local bridge = {}

    local function finish(status, values)
        local request = pending
        pending = nil
        onResult(request.id, status, values)
    end

    script:RegisterServerSignalHandler("runSaveAck", function(_, params)
        if not pending or type(params) ~= "table" or params[1] ~= pending.id then return end
        local status = statuses[params[2]]
        local data = copyList(params[5], capacity)
        if not status or not data or not integer(params[3]) or not integer(params[4]) or
            params[3] ~= #data or params[4] ~= checksum(data) then
            finish("ERR_READ_FAILED")
            return
        end
        if status == "ERR_REJECTED" or status == "ERR_READ_FAILED" then
            finish(#data == 1 and data[1] == 0 and status or "ERR_READ_FAILED")
            return
        end
        if (status == "OK_DATA" and #data == 0) or (status == "OK_EMPTY" and #data ~= 0) then
            finish("ERR_READ_FAILED")
            return
        end
        if pending.operation ~= load then
            if #pending.data ~= #data then
                finish("ERR_READ_FAILED")
                return
            end
            for index, value in ipairs(pending.data) do
                if data[index] ~= value then
                    finish("ERR_READ_FAILED")
                    return
                end
            end
        end
        finish(status, data)
    end)

    local function send(operation, data)
        if closed or pending or nextId == maxInteger then return nil, "ERR_REJECTED" end
        local validated = copyList(data, capacity)
        if not validated then return nil, "ERR_REJECTED" end
        nextId = nextId + 1
        local request = {id = nextId, operation = operation, data = validated, elapsed = 0}
        pending = request
        local signal = game.ServerSignal("runSaveRequest")
        signal:AddInt(request.id)
        signal:AddInt(operation)
        signal:AddInt(#validated)
        signal:AddInt(checksum(validated))
        signal:AddIntList(validated)
        signal:SendSignal()
        return request.id
    end

    -- A send returns the request ID, or nil and ERR_REJECTED for a local refusal.
    -- Matching acknowledgements run onResult with a status and data only on success.
    function bridge.save(data) return send(save, data) end
    function bridge.load() return send(load, {}) end
    function bridge.clear() return send(clear, {}) end

    function bridge.update(dt)
        if pending then
            pending.elapsed = pending.elapsed + dt
            if pending.elapsed >= 10 then finish("ERR_READ_FAILED") end
        end
    end

    function bridge.close()
        if closed then return end
        closed = true
        script:UnregisterServerSignalHandler("runSaveAck")
        if pending then finish("ERR_READ_FAILED") end
    end

    return bridge
end

return Bridge

# 模型操作完整目录（生成）

由 pnpm schema 从原生 Schema 派生的操作定义和版本目录生成，不手工编辑。
47 种原生动作各有一个操作入口；可调用不代表前置条件已满足。当前 1.21.1 实测范围见 PROJECT_STATUS.md。参数细节查 operations.schema.json 或 operation_schema 查询。
craft 的 count 与 repetitions 必须二选一；? 表示可省略。引用、窗口与证据边界见 basic-operations.md。

|type|参数|1.21.1|1.21.6|
|---|---|---|---|
|move|controls, durationMs|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|look|yaw, pitch|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|equip|item, destination|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|unequip|destination|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|select_slot|slot|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|use_item|durationMs, offHand|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|consume|无|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|toss|item, count|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|wait|durationMs|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|wait_ticks|ticks|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|move_ticks|controls, ticks|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|use_item_ticks|ticks, offHand|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|fish_once|无|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|vehicle_control|left, forward, ticks|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|dismount|无|可调用（版本/能力门通过）|新输入包分支的下乘语义未验证|
|say|message|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|close_window|无|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|clear_cursor|无|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|look_at|targetRef|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|look_at_entity|part, targetRef|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|navigate|range, targetRef|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|follow|distance, durationMs, targetRef|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|dig|targetRef|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|place|face, half?, sneak?, lookYaw?, lookPitch?, targetRef, item|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|activate_block|targetRef|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|activate_entity|targetRef|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|attack_once|targetRef|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|engage_entity|durationMs?=12000, retreatHealth?=6, allowShield?=true, allowEat?=true, allowPlayerTarget?=false, playerSweepGuardDistance?=2, targetRef|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|craft|item, count?, repetitions?, recipeRef, tableRef?|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|container_transfer|direction, item, count, targetRef|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|wait_until|condition|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|place_entity|face, targetRef, item|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|activate_entity_at|offset, targetRef|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|craft_output|item, outputCount, recipeRef, tableRef?|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|container_inspect|targetRef|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|inventory_move|sourceRef, destinationRef|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|furnace_inspect|targetRef|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|furnace_put|slot, item, count, targetRef|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|furnace_take|slot, expectedItem, minCount, targetRef|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|brewing_inspect|targetRef|酿造槽位仅适配 1.21.6|可调用（版本/能力门通过）|
|brewing_put|destinationSlot, targetRef, sourceRef|酿造槽位仅适配 1.21.6|可调用（版本/能力门通过）|
|brewing_take|targetRef, itemRef|酿造槽位仅适配 1.21.6|可调用（版本/能力门通过）|
|trade_inspect|targetRef|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|trade|repetitions, targetRef, offerRef|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|enchant|choice, maxLevelCost, targetRef, itemRef|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|anvil|rename?, maxLevelCost, targetRef, itemRef, secondRef?|可调用（版本/能力门通过）|可调用（版本/能力门通过）|
|mount|targetRef|可调用（版本/能力门通过）|可调用（版本/能力门通过）|

package org.simbridge;

import com.google.gson.*;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.MenuProvider;
import net.minecraft.world.entity.player.Inventory;
import net.minecraft.world.inventory.*;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;

final class Windows {
    private static final String POT = "farmersdelight:cooking_pot";

    static JsonObject handle(ServerPlayer player, String method, JsonObject params) {
        AbstractContainerMenu menu = player.containerMenu;
        if (menu == player.inventoryMenu || !menu.stillValid(player)
                || params.has("windowId") && menu.containerId != params.get("windowId").getAsInt())
            throw new BridgeRpc.Failure("No matching open window");
        if (method.equals("window.close")) {
            // Reject an occupied cursor. The TS caller must safely return its stack before closing.
            if (!menu.getCarried().isEmpty()) throw new BridgeRpc.Failure("Cursor occupied");
            player.closeContainer();
            // Modded menus sync via containerId != 0; flush player inventoryMenu (window 0) so Mineflayer sees new items immediately.
            player.inventoryMenu.sendAllDataToRemote();
            JsonObject closed = new JsonObject();
            closed.addProperty("closed", player.containerMenu == player.inventoryMenu);
            return closed;
        }
        String type = type(menu);
        if (method.equals("window.click")) {
            int index = params.get("slot").getAsInt();
            if (player.isSpectator() || index >= menu.slots.size() || !menu.getSlot(index).isActive()
                    || (POT.equals(type) && index == 6)) throw new BridgeRpc.Failure("Invalid or read-only slot");
            int button = params.has("button") && "right".equals(params.get("button").getAsString()) ? 1 : 0;
            ClickType click = params.has("shift") && params.get("shift").getAsBoolean()
                    ? ClickType.QUICK_MOVE : ClickType.PICKUP;
            menu.clicked(index, button, click, player);
            menu.broadcastChanges();
            if (player.containerMenu != menu) throw new BridgeRpc.Failure("Window changed during click");
        }
        JsonObject result = new JsonObject();
        result.addProperty("windowId", menu.containerId);
        result.addProperty("title", title(menu, type));
        result.addProperty("menuType", type);
        JsonArray slots = new JsonArray();
        for (int i = 0; i < menu.slots.size(); i++) {
            Slot slot = menu.getSlot(i);
            JsonObject record = new JsonObject();
            record.addProperty("slot", i);
            String role = role(type, i, slot);
            record.addProperty("role", role);
            JsonArray tags = new JsonArray();
            if (POT.equals(type) && role.equals("input")) tags.add("#c:foods");
            record.add("acceptedTags", tags);
            record.add("item", stack(slot.getItem()));
            slots.add(record);
        }
        result.add("slots", slots);
        result.add("cursor", stack(menu.getCarried()));
        return result;
    }

    private static String type(AbstractContainerMenu menu) {
        try {
            var id = BuiltInRegistries.MENU.getKey(menu.getType());
            if (id != null) return id.toString();
        } catch (UnsupportedOperationException ignored) { }
        return "simbridge:unknown";
    }

    private static String title(AbstractContainerMenu menu, String type) {
        // The opening packet's title is not stored on AbstractContainerMenu.
        if (POT.equals(type)) {
            try {
                if (menu.getClass().getField("blockEntity").get(menu) instanceof MenuProvider provider)
                    return provider.getDisplayName().getString();
            } catch (ReflectiveOperationException ignored) { }
        }
        try {
            if (menu.getClass().getMethod("getTileEntity").invoke(menu) instanceof MenuProvider provider)
                return provider.getDisplayName().getString();
        } catch (ReflectiveOperationException | RuntimeException ignored) { }
        for (Slot slot : menu.slots) {
            if (!(slot.container instanceof Inventory) && slot.container instanceof MenuProvider provider)
                return provider.getDisplayName().getString();
        }
        return type;
    }

    private static String role(String type, int index, Slot slot) {
        if (slot.container instanceof Inventory) return "player";
        if (POT.equals(type) && index < 9) return index < 6 ? "input" : index == 7 ? "catalyst" : "output";
        String reflected = reflectedSlotRole(slot);
        if (reflected != null) return reflected;
        if (slot instanceof FurnaceFuelSlot || (type.equals("minecraft:brewing_stand") && index == 4)) return "fuel";
        if (slot instanceof ResultSlot || slot instanceof FurnaceResultSlot) return "output";
        if (!slot.isActive()) return "unknown";
        ItemStack probe = slot.hasItem() ? slot.getItem().copy() : Items.STONE.getDefaultInstance();
        return slot.mayPlace(probe) ? "input" : "output";
    }

    private static String reflectedSlotRole(Slot slot) {
        try {
            Object slotType = slot.getClass().getMethod("getSlotType").invoke(slot);
            if (slotType != null) {
                return switch (slotType.toString()) {
                    case "INPUT", "NORMAL" -> "input";
                    case "OUTPUT" -> "output";
                    case "EXTRA" -> "catalyst";
                    case "POWER" -> "fuel";
                    case "IGNORED", "VALIDITY" -> "unknown";
                    default -> null;
                };
            }
        } catch (ReflectiveOperationException | RuntimeException ignored) { }
        return null;
    }

    static String itemId(ItemStack stack) {
        return BuiltInRegistries.ITEM.getKey(stack.getItem()).toString();
    }

    static JsonElement stack(ItemStack stack) {
        return stack.isEmpty() ? JsonNull.INSTANCE : amount(itemId(stack), stack.getCount());
    }

    static JsonObject amount(String item, int count) {
        JsonObject result = new JsonObject();
        result.addProperty("item", item);
        result.addProperty("count", count);
        return result;
    }
}

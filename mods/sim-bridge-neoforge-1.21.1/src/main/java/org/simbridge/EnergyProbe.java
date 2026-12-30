package org.simbridge;

import java.lang.reflect.Method;

/** Reads Mekanism-style energy containers without a compile-time mod dependency. */
final class EnergyProbe {
    record Reading(long stored, long capacity) { }

    static Reading reflect(Object blockEntity) {
        if (blockEntity == null) return null;
        try {
            Method getter = publicMethod(blockEntity.getClass(), "getEnergyContainer");
            if (getter == null) return null;
            Object container = getter.invoke(blockEntity);
            if (container == null) return null;
            Method energy = publicMethod(container.getClass(), "getEnergy");
            Method max = publicMethod(container.getClass(), "getMaxEnergy");
            if (energy == null || max == null) return null;
            Object storedValue = energy.invoke(container);
            Object capacityValue = max.invoke(container);
            if (!(storedValue instanceof Number storedNumber) || !(capacityValue instanceof Number capacityNumber))
                return null;
            long stored = storedNumber.longValue();
            long capacity = capacityNumber.longValue();
            return stored >= 0 && capacity >= 0 ? new Reading(stored, capacity) : null;
        } catch (ReflectiveOperationException | RuntimeException | LinkageError e) {
            return null;
        }
    }

    private static Method publicMethod(Class<?> type, String name) {
        try {
            return type.getMethod(name);
        } catch (NoSuchMethodException | SecurityException e) {
            return null;
        }
    }
}

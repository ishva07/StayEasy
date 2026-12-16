import crypto from 'crypto';
import prisma from '../../config/db';

const uid = () => crypto.randomUUID().slice(0, 8); // names must be unique in the DB

// Creates the minimum a booking needs: a user, a hotel and a room
export async function createTestRoom(price = 1500) {
  const role = await prisma.role.upsert({
    where: { name: 'TEST_USER' },
    update: {},
    create: { name: 'TEST_USER' },
  });
  const user = await prisma.user.create({
    data: {
      email: `user-${uid()}@example.com`,
      password: 'not-a-real-hash',
      firstName: 'Test',
      lastName: 'User',
      roleId: role.id,
    },
  });
  const hotel = await prisma.hotel.create({
    data: { name: `Test Hotel ${uid()}`, description: 'Test hotel' },
  });
  const room = await prisma.room.create({
    data: { name: `Room ${uid()}`, capacity: 2, price, hotelId: hotel.id },
  });
  return { user, hotel, room };
}

// Empties the sandbox. The ORDER matters: children first, parents last,
// because of foreign keys (a Booking can't outlive its Room).
export async function cleanDb() {
  await prisma.payment.deleteMany();
  await prisma.review.deleteMany();
  await prisma.booking.deleteMany();
  await prisma.room.deleteMany();
  await prisma.hotel.deleteMany();
  await prisma.refreshToken.deleteMany();
  await prisma.user.deleteMany();
  await prisma.role.deleteMany();
  await prisma.webhookEvent.deleteMany();
}